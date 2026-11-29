// The GPUI product link for one Browser tab's file offer.
//
// CEF builds a page once, long before any one Browser request exists. The
// page therefore holds one `BrowserFileHostSlot`, made at CEF construction,
// whose current inner host is minted for the exact conversation, tab, request
// and deadline when the typed `file_offer` operation arms it. The CEF callback
// supplies the actual `PageId`; only then is the host page-bound.
//
// A slot never selects, opens, reads or copies a file. The app-side offer bar
// (drawn by `web_panels::browser_view`) asks the person through the ordinary
// native picker, opens only the descriptors that picker returned, and hands
// them to the reviewed one-use approval path. The automation fixture injects a
// made-up private descriptor only under `feature = "automation"`.
#![cfg(target_os = "macos")]

use super::browser_file_host::{BrowserFileHost, InputRequest, Owner, Refusal};
use crate::highlights::palette;
use crate::push_button::PushButton;
use crate::style::{self, px};
use gpui_kit::component::h_flex;
use gpui_kit::prelude::*;
use gpui_kit::*;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Instant;
use threadbear_core::tr;
use threadbear_web::{
    ChooserId, ChooserView, DocumentId, DownloadId, DownloadTerminal, DownloadView,
    FileAttachmentHost, FileGrantKey, FileHandle, Limits, NativeChooserMode, PageId,
    TransferFailure,
};

#[derive(Default)]
struct SlotState {
    inner: Option<Arc<BrowserFileHost>>,
    page: Option<PageId>,
    document: Option<DocumentId>,
    offer: Option<ChooserId>,
    /// The one exact CEF chooser witness the typed command waits for. A new
    /// arm replaces it; a timeout or disarm drops it.
    witness: Option<futures::channel::oneshot::Sender<ChooserId>>,
    closed: bool,
}

/// The stable CEF-side host object for one Browser tab. Its inner host is
/// replaced for each typed request, so a later request cannot inherit an
/// earlier one's permission.
pub(crate) struct BrowserFileHostSlot {
    conversation: String,
    tab: String,
    root: PathBuf,
    limits: Limits,
    state: Mutex<SlotState>,
}

impl BrowserFileHostSlot {
    pub(crate) fn new(conversation: &str, tab: &str) -> Arc<Self> {
        Arc::new(Self {
            conversation: conversation.to_owned(),
            tab: tab.to_owned(),
            root: staging_root(),
            limits: Limits::default(),
            state: Mutex::new(SlotState::default()),
        })
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, SlotState> {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn make_inner(
        &self,
        request: &str,
        page: PageId,
        deadline: Instant,
    ) -> Result<Arc<BrowserFileHost>, Refusal> {
        let owner = Owner::new(&self.conversation, &self.tab, request, page, deadline)
            .map_err(|_| Refusal::UnknownRequest)?;
        BrowserFileHost::new(&self.root, owner, self.limits)
            .map(Arc::new)
            .map_err(|_| Refusal::Unavailable)
    }

    /// Called by the typed `file_offer` command immediately before its native
    /// click. Both identities are already read from the live CEF page. The
    /// returned sender receives the exact CEF chooser witness if the click
    /// really admits one.
    pub(crate) fn arm(
        &self,
        request: &str,
        page: PageId,
        document: DocumentId,
        mode: NativeChooserMode,
        deadline: Instant,
        witness: futures::channel::oneshot::Sender<ChooserId>,
    ) -> Result<(), Refusal> {
        let inner = self.make_inner(request, page, deadline)?;
        inner.arm_agent_file_offer(document, mode, deadline)?;
        let mut state = self.lock();
        if state.closed {
            return Err(Refusal::Unavailable);
        }
        state.inner = Some(inner);
        state.page = Some(page);
        state.document = Some(document);
        state.offer = None;
        state.witness = Some(witness);
        Ok(())
    }

    /// No later native click will happen, or no chooser witness arrived in
    /// the bounded wait. Drops the unconsumed capability and its sender.
    pub(crate) fn disarm(&self) {
        let mut state = self.lock();
        state.document = None;
        state.offer = None;
        state.witness = None;
        if let Some(inner) = &state.inner {
            inner.disarm_agent_file_offer();
        }
    }

    pub(crate) fn approve_input(&self, request: InputRequest) -> Result<(), Refusal> {
        self.lock()
            .inner
            .as_ref()
            .ok_or(Refusal::UnknownRequest)?
            .approve_input(request)
    }

    pub(crate) fn discard_chooser(&self, chooser: ChooserId) {
        if let Some(inner) = self.lock().inner.as_ref() {
            inner.discard_chooser(chooser);
        }
    }

    fn take(&self, page: PageId, mode: NativeChooserMode) -> Option<DocumentId> {
        let state = self.lock();
        if state.closed || state.page != Some(page) {
            return None;
        }
        let inner = state.inner.as_ref()?.clone();
        inner.take_agent_file_offer(page, mode)
    }
}

impl FileAttachmentHost for BrowserFileHostSlot {
    fn limits(&self) -> Limits {
        self.limits
    }

    fn take_agent_file_offer(&self, page: PageId, mode: NativeChooserMode) -> Option<DocumentId> {
        self.take(page, mode)
    }

    fn disarm_agent_file_offer(&self) {
        Self::disarm(self);
    }

    fn agent_file_offer_opened(&self, page: PageId, chooser: ChooserId) {
        let mut state = self.lock();
        if state.page != Some(page) || state.document != Some(chooser.document()) {
            return;
        }
        if let Some(inner) = state.inner.as_ref() {
            inner.agent_file_offer_opened(page, chooser);
        }
        state.offer = Some(chooser);
        if let Some(witness) = state.witness.take() {
            let _ = witness.send(chooser);
        }
    }

    fn agent_file_offer_answered(&self, page: PageId, chooser: ChooserId) {
        let mut state = self.lock();
        if state.page != Some(page) || state.offer != Some(chooser) {
            return;
        }
        state.offer = None;
        state.witness = None;
        if let Some(inner) = state.inner.as_ref() {
            inner.agent_file_offer_answered(chooser);
        }
    }

    fn agent_file_offer_cancelled(&self, page: PageId, chooser: ChooserId) {
        let mut state = self.lock();
        if state.page != Some(page) || state.offer != Some(chooser) {
            return;
        }
        state.offer = None;
        state.witness = None;
        if let Some(inner) = state.inner.as_ref() {
            inner.agent_file_offer_cancelled(chooser);
        }
    }

    fn agent_document_changed(&self, page: PageId, document: DocumentId) {
        let mut state = self.lock();
        state.witness = None;
        state.offer = None;
        state.document = None;
        if let Some(inner) = state.inner.as_ref() {
            inner.agent_document_changed(page, document);
        }
    }

    fn agent_host_closed(&self, page: PageId) {
        let mut state = self.lock();
        state.closed = true;
        state.witness = None;
        state.offer = None;
        state.document = None;
        if let Some(inner) = state.inner.as_ref() {
            inner.agent_host_closed(page);
        }
    }

    fn upload_path(&self, grant: FileGrantKey) -> Option<String> {
        self.lock().inner.as_ref()?.upload_path(grant)
    }

    fn allow_download(
        &self,
        _page: PageId,
        _url: Option<&str>,
        _request_method: Option<&str>,
    ) -> bool {
        // Stage 7: ownership and authorization are not yet attached to the
        // exact pinned CEF download callback sequence in one typed request.
        false
    }

    fn download_partial(&self, _id: DownloadId, _view: &DownloadView) -> Option<String> {
        None
    }

    fn verify_download(
        &self,
        _artifact: &threadbear_web::ArtifactView,
    ) -> Result<(), TransferFailure> {
        Err(TransferFailure::Interrupted)
    }

    fn publish_download(&self, _terminal: &DownloadTerminal) {}
}

fn staging_root() -> PathBuf {
    threadbear_client::config::RunnerConfig::from_env()
        .home
        .join("browser-file-staging")
}

fn current_offer(
    thread: &str,
    tab: &str,
    cx: &App,
) -> Option<(
    std::rc::Rc<threadbear_web::PanelPage>,
    Arc<BrowserFileHostSlot>,
    ChooserView,
)> {
    let panels = super::panels(cx)?;
    let page = super::browser_tab_page(thread, tab, cx)?;
    let offer = page.file_offer()?;
    let slot = panels
        .read(cx)
        .browser_tabs
        .get(thread, tab)
        .map(|tab| tab.file_host.clone())?;
    Some((page, slot, offer))
}

/// The small app-side offer bar. It only offers the person a real native
/// picker or a cancel; it never shows a page-supplied filename or path.
pub(crate) fn offer_bar(
    thread: &str,
    tab: &str,
    page: &std::rc::Rc<threadbear_web::PanelPage>,
    _window: &mut Window,
    cx: &mut App,
) -> Option<AnyElement> {
    let offer = page.file_offer()?;
    let palette = palette(cx);
    let id = offer.id;
    let multiple = offer.multiple;
    let thread = thread.to_owned();
    let tab = tab.to_owned();
    let choose_thread = thread.clone();
    let choose_tab = tab.clone();
    let cancel_thread = thread;
    let cancel_tab = tab;
    Some(
        h_flex()
            .id("browser-file-offer")
            .flex_none()
            .items_center()
            .gap(px(8.))
            .px(px(8.))
            .py(px(5.))
            .rounded(px(6.))
            .border_1()
            .border_color(palette.card_border)
            .bg(palette.card)
            .child(
                div()
                    .flex_1()
                    .text_size(px(style::size::LABEL))
                    .text_color(palette.fg)
                    .child(tr!(
                        "This page asks for files. Choose them yourself; nothing is read until you do."
                    )),
            )
            .child(
                PushButton::new(
                    "browser-file-offer-choose",
                    tr!("Choose files"),
                    tr!("Choose files for this page"),
                )
                .small()
                .render(cx, move |_, window, cx| {
                    choose(&choose_thread, &choose_tab, id, multiple, window, cx);
                }),
            )
            .child(
                PushButton::new(
                    "browser-file-offer-cancel",
                    tr!("Cancel"),
                    tr!("Cancel this file request"),
                )
                .small()
                .render(cx, move |_, _, cx| {
                    cancel(&cancel_thread, &cancel_tab, id, cx);
                }),
            )
            .into_any_element(),
    )
}

fn same_offer(
    thread: &str,
    tab: &str,
    id: ChooserId,
    cx: &App,
) -> Option<std::rc::Rc<threadbear_web::PanelPage>> {
    let page = super::browser_tab_page(thread, tab, cx)?;
    page.file_offer().filter(|offer| offer.id == id)?;
    Some(page)
}

fn cancel(thread: &str, tab: &str, id: ChooserId, cx: &mut App) {
    if let Some(page) = same_offer(thread, tab, id, cx) {
        let _ = page.cancel_file_offer(id);
        if let Some(panels) = super::panels(cx) {
            panels.update(cx, |_, cx| cx.notify());
        }
    }
}

fn choose(
    thread: &str,
    tab: &str,
    id: ChooserId,
    multiple: bool,
    _window: &mut Window,
    cx: &mut App,
) {
    let Some((_page, slot, offer)) = current_offer(thread, tab, cx) else {
        return;
    };
    if offer.id != id || !same_offer(thread, tab, id, cx).is_some() {
        return;
    }
    let Some(panels) = super::panels(cx) else {
        return;
    };
    let opened = panels.update(cx, |p, _| {
        let mut choosing = p.file_choosing.borrow_mut();
        if !choosing.is_empty() {
            // One person-requested native picker at a time, whichever tab or
            // offer asked; a second click can never stack a dialog.
            return false;
        }
        choosing.insert(id);
        true
    });
    if !opened {
        return;
    }
    let thread = thread.to_owned();
    let tab = tab.to_owned();
    let selected = cx.prompt_for_paths(PathPromptOptions {
        files: true,
        directories: false,
        multiple,
        prompt: Some(tr!("Choose files").into()),
    });
    cx.spawn(async move |cx| {
        let paths = selected.await.ok().and_then(Result::ok).flatten();
        let _ = cx.update(|cx| {
            let did = if let Some(paths) = paths {
                if let Some(page) = same_offer(&thread, &tab, id, cx) {
                    if paths.len() > 32 {
                        cancel_after_refusal(&thread, &tab, id, cx);
                        false
                    } else {
                        let mut handles = Vec::with_capacity(paths.len());
                        let mut failed = false;
                        for (index, path) in paths.iter().enumerate() {
                            let Ok(file) = threadbear_core::open_policy::local_open(path) else {
                                failed = true;
                                break;
                            };
                            let Ok(meta) = file.metadata() else {
                                failed = true;
                                break;
                            };
                            let name = path
                                .file_name()
                                .and_then(|name| name.to_str())
                                .unwrap_or("file");
                            let handle = FileHandle::new(index as u64 + 1, name, meta.len(), None);
                            let request = InputRequest::new(
                                id,
                                id.document(),
                                handle.clone(),
                                file,
                                offer.deadline,
                            );
                            if slot.approve_input(request).is_err() {
                                failed = true;
                                break;
                            }
                            handles.push(handle);
                        }
                        if failed {
                            cancel_after_refusal(&thread, &tab, id, cx);
                            false
                        } else if handles.is_empty() {
                            let _ = page.cancel_file_offer(id);
                            false
                        } else {
                            let accepted = page.answer_file_offer(id, handles);
                            let accepted = matches!(
                                &accepted,
                                Ok(threadbear_web::LiveChooserAnswer::Accepted { .. })
                            );
                            if !accepted {
                                cancel_after_refusal(&thread, &tab, id, cx);
                            }
                            accepted
                        }
                    }
                } else {
                    false
                }
            } else {
                false
            };
            end_choose(cx, id);
            if let Some(panels) = super::panels(cx) {
                panels.update(cx, |_, cx| cx.notify());
            }
            did
        });
    })
    .detach();
}

fn end_choose(cx: &mut App, id: ChooserId) {
    if let Some(panels) = super::panels(cx) {
        panels.update(cx, |p, _| {
            p.file_choosing.borrow_mut().remove(&id);
        });
    }
}

fn cancel_after_refusal(thread: &str, tab: &str, id: ChooserId, cx: &mut App) {
    if let Some(page) = super::browser_tab_page(thread, tab, cx) {
        let _ = page.cancel_file_offer(id);
    }
}

#[cfg(feature = "automation")]
pub(crate) fn fixture_choose(thread: &str, tab: &str, cx: &mut App) -> Result<(), String> {
    let Some((page, slot, offer)) = current_offer(thread, tab, cx) else {
        return Err("there is no app file offer".into());
    };
    let root = staging_root().join("fixture");
    threadbear_core::private_file::dir(&root)
        .map_err(|_| "the fixture staging folder is unavailable".to_owned())?;
    let path = root.join(format!("fixture-{}.txt", std::process::id()));
    threadbear_core::private_file::write(&path, b"threadbear file-offer fixture\n")
        .map_err(|_| "the fixture file could not be written".to_owned())?;
    let file = threadbear_core::private_file::open_private(&path)
        .map_err(|_| "the fixture file could not be opened".to_owned())?;
    let meta = file
        .metadata()
        .map_err(|_| "the fixture file could not be measured".to_owned())?;
    let handle = FileHandle::new(1, "fixture.txt", meta.len(), Some("text/plain"));
    let request = InputRequest::new(
        offer.id,
        offer.id.document(),
        handle.clone(),
        file,
        offer.deadline,
    );
    slot.approve_input(request)
        .map_err(|refusal| refusal.as_str().to_owned())?;
    let result = match page.answer_file_offer(offer.id, vec![handle]) {
        Ok(threadbear_web::LiveChooserAnswer::Accepted { .. }) => Ok(()),
        Ok(_) => Err("the fixture offer was not accepted".into()),
        Err(_) => Err("the fixture offer was unavailable".into()),
    };
    let _ = std::fs::remove_file(&path);
    result
}

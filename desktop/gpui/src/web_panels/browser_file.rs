// The GPUI product link for one Browser tab's file offer.
//
// The stable CEF-side slot holds the identity of a single file choice for
// its live Browser document. GPUI resolves and revalidates the exact node,
// shows the offer and opens the ordinary picker after the person asks.
// Only descriptors returned by that picker reach the reusable one-use
// staging host and the fixed renderer assignment. CEF callbacks never
// enter the GPUI picker or send DevTools commands.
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
    ChooserId, ChooserOwner, ChooserView, DocumentId, DownloadId, DownloadTerminal, DownloadView,
    FileAttachmentHost, FileGrantKey, FileHandle, Limits, PageId, TransferFailure,
};

#[derive(Default)]
struct SlotState {
    inner: Option<Arc<BrowserFileHost>>,
    page: Option<PageId>,
    document: Option<DocumentId>,
    offer: Option<ChooserId>,
    /// The exact chooser whose answer already settled, so a before-dispatch
    /// assignment refusal can still remove only that chooser's staged copy.
    answered: Option<ChooserId>,
    /// The resolved production exact-node target for this app offer.
    exact: Option<crate::browser_direct::exact_file::Target>,
    /// One exact assignment is in flight; a new offer must not clean its
    /// object group before it sends.
    assigning: Option<ChooserId>,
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

    /// Open the one app-owned exact offer. No CEF callback or witness exists;
    /// `Files` has already minted the chooser and the resolved target is held
    /// until the person answers or the document changes.
    pub(crate) fn open_exact(
        &self,
        request: &str,
        chooser: ChooserId,
        target: &crate::browser_direct::exact_file::Target,
    ) -> Result<(), Refusal> {
        let page = chooser.page();
        let document = chooser.document();
        let mut state = self.lock();
        Self::can_offer(&state, document)?;
        let inner = self.make_inner(request, page, target.deadline())?;
        inner.agent_file_offer_opened(page, chooser);
        state.inner = Some(inner);
        state.page = Some(page);
        state.document = Some(document);
        state.offer = Some(chooser);
        state.answered = None;
        state.exact = Some(target.clone());
        Ok(())
    }

    pub(crate) fn ensure_can_offer(&self, document: DocumentId) -> Result<(), Refusal> {
        Self::can_offer(&self.lock(), document)
    }

    fn can_offer(state: &SlotState, document: DocumentId) -> Result<(), Refusal> {
        if state.closed || state.assigning.is_some() || state.offer.is_some() {
            return Err(Refusal::Unavailable);
        }
        // Replacing the host would lose ownership of the previous staged
        // files while the renderer can still read them through this document.
        if state.document == Some(document) && state.answered.is_some() {
            return Err(Refusal::AlreadyFinished);
        }
        Ok(())
    }

    pub(crate) fn exact_target(
        &self,
        chooser: ChooserId,
    ) -> Option<crate::browser_direct::exact_file::Target> {
        let state = self.lock();
        if state.offer != Some(chooser) {
            return None;
        }
        state.exact.clone()
    }

    /// Take the target only for this exact chooser. The offer itself remains
    /// until the answer/cancel path clears it, so the host still discards the
    /// right staged copies.
    pub(crate) fn take_exact(
        &self,
        chooser: ChooserId,
    ) -> Option<crate::browser_direct::exact_file::Target> {
        let mut state = self.lock();
        if state.offer != Some(chooser) {
            return None;
        }
        state.exact.take()
    }

    pub(crate) fn begin_assign(&self, chooser: ChooserId) -> bool {
        let mut state = self.lock();
        if state.assigning.is_some() || state.answered != Some(chooser) {
            return false;
        }
        state.assigning = Some(chooser);
        true
    }

    fn finish_assign(&self, chooser: ChooserId) {
        let mut state = self.lock();
        if state.assigning == Some(chooser) {
            state.assigning = None;
        }
    }

    /// Assignment failed after the exact offer was answered; drop this
    /// chooser's staged copies by the same one-use identity. Never touches
    /// another chooser or an unrelated file.
    pub(crate) fn discard_exact(&self, chooser: ChooserId) {
        let mut state = self.lock();
        if state.offer != Some(chooser) && state.answered != Some(chooser) {
            return;
        }
        if state.offer == Some(chooser) {
            state.offer = None;
            state.exact = None;
        }
        state.answered = None;
        if let Some(inner) = state.inner.as_ref() {
            inner.discard_chooser(chooser);
        }
    }

    pub(crate) fn approve_input(&self, request: InputRequest) -> Result<(), Refusal> {
        self.lock()
            .inner
            .as_ref()
            .ok_or(Refusal::UnknownRequest)?
            .approve_input(request)
    }
}

impl FileAttachmentHost for BrowserFileHostSlot {
    fn limits(&self) -> Limits {
        self.limits
    }

    fn agent_file_offer_answered(&self, page: PageId, chooser: ChooserId) {
        let mut state = self.lock();
        if state.page != Some(page) || state.offer != Some(chooser) {
            return;
        }
        state.offer = None;
        state.answered = Some(chooser);
        state.exact = None;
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
        state.answered = None;
        state.exact = None;
        state.assigning = None;
        if let Some(inner) = state.inner.as_ref() {
            inner.agent_file_offer_cancelled(chooser);
        }
    }

    fn agent_document_changed(&self, page: PageId, document: DocumentId) {
        let mut state = self.lock();
        state.offer = None;
        state.answered = None;
        state.exact = None;
        state.assigning = None;
        state.document = None;
        if let Some(inner) = state.inner.as_ref() {
            inner.agent_document_changed(page, document);
        }
    }

    fn agent_host_closed(&self, page: PageId) {
        let mut state = self.lock();
        state.closed = true;
        state.offer = None;
        state.answered = None;
        state.exact = None;
        state.assigning = None;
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
                        "The file you choose is made available to this site. The page may act on its own file input."
                    )),
            )
            .child(
                PushButton::new(
                    "browser-file-offer-choose",
                    tr!("Choose files"),
                    tr!("Choose files for this page"),
                )
                .small()
                .render(cx, move |_, _, cx| {
                    choose(&choose_thread, &choose_tab, id, multiple, cx);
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
    if super::browser_selected(thread, cx).as_deref() != Some(tab) {
        return None;
    }
    let page = super::browser_tab_page(thread, tab, cx)?;
    if page.hidden() || page.loading() {
        return None;
    }
    page.file_offer().filter(|offer| offer.id == id)?;
    Some(page)
}

fn cancel(thread: &str, tab: &str, id: ChooserId, cx: &mut App) {
    if let Some(page) = same_offer(thread, tab, id, cx) {
        if let Some(slot) = super::browser_tab(thread, tab, cx).map(|tab| tab.file_host) {
            if let Some(target) = slot.exact_target(id) {
                crate::browser_direct::exact_file::release_now(
                    page.as_ref(),
                    target.object(),
                    target.group(),
                );
            }
        }
        let _ = page.cancel_file_offer(id);
        if let Some(panels) = super::panels(cx) {
            panels.update(cx, |_, cx| cx.notify());
        }
    }
}

fn choose(thread: &str, tab: &str, id: ChooserId, multiple: bool, cx: &mut App) {
    let Some((_, slot, offer)) = current_offer(thread, tab, cx) else {
        return;
    };
    if offer.id != id
        || slot.exact_target(id).is_none()
        || same_offer(thread, tab, id, cx).is_none()
    {
        return;
    }
    let Some(panels) = super::panels(cx) else {
        return;
    };
    let opened = panels.update(cx, |p, _| {
        let mut choosing = p.file_choosing.borrow_mut();
        if !choosing.is_empty() {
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
        let work = cx.update(
            |cx| -> Option<(
                crate::browser_direct::exact_file::Target,
                Vec<String>,
                ChooserId,
            )> {
                let page = same_offer(&thread, &tab, id, cx)?;
                let Some(paths) = paths else {
                    cancel(&thread, &tab, id, cx);
                    return None;
                };
                if paths.len() > 32 {
                    cancel_after_refusal(&thread, &tab, id, cx);
                    return None;
                }
                let target = slot.exact_target(id)?;
                let mut handles = Vec::with_capacity(paths.len());
                for (index, path) in paths.iter().enumerate() {
                    let Ok(file) = threadbear_core::open_policy::local_open(path) else {
                        cancel_after_refusal(&thread, &tab, id, cx);
                        return None;
                    };
                    let Ok(meta) = file.metadata() else {
                        cancel_after_refusal(&thread, &tab, id, cx);
                        return None;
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
                        target.deadline(),
                    );
                    if slot.approve_input(request).is_err() {
                        cancel_after_refusal(&thread, &tab, id, cx);
                        return None;
                    }
                    handles.push(handle);
                }
                if handles.is_empty() {
                    let _ = page.cancel_file_offer(id);
                    return None;
                }
                let mut staged = Vec::with_capacity(handles.len());
                for handle in &handles {
                    let grant = FileGrantKey::new(id, ChooserOwner::Agent, handle.id());
                    let Some(path) = slot.upload_path(grant) else {
                        cancel_after_refusal(&thread, &tab, id, cx);
                        return None;
                    };
                    staged.push(path);
                }
                let Some(target) = slot.take_exact(id) else {
                    let _ = page.cancel_file_offer(id);
                    slot.discard_exact(id);
                    return None;
                };
                let accepted = matches!(
                    page.answer_exact_file_offer(id, handles),
                    Ok(threadbear_web::LiveChooserAnswer::Accepted { .. })
                );
                if !accepted {
                    crate::browser_direct::exact_file::release_now(
                        page.as_ref(),
                        target.object(),
                        target.group(),
                    );
                    let _ = page.cancel_file_offer(id);
                    slot.discard_exact(id);
                    return None;
                }
                Some((target, staged, id))
            },
        );
        let Some((target, staged, id)) = work else {
            let _ = cx.update(|cx| {
                end_choose(cx, id);
                if let Some(panels) = super::panels(cx) {
                    panels.update(cx, |_, cx| cx.notify());
                }
            });
            return;
        };
        if !slot.begin_assign(id) {
            slot.discard_exact(id);
            let _ = cx.update(|cx| {
                end_choose(cx, id);
                if let Some(panels) = super::panels(cx) {
                    panels.update(cx, |_, cx| cx.notify());
                }
            });
            return;
        }
        let result = crate::browser_direct::exact_file::assign(&target, &staged, cx).await;
        let _ = cx.update(|cx| {
            slot.finish_assign(id);
            if let Err(failure) = &result {
                if !failure.dispatched {
                    slot.discard_exact(id);
                }
            }
            end_choose(cx, id);
            if let Some(panels) = super::panels(cx) {
                panels.update(cx, |_, cx| cx.notify());
            }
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
        if let Some(slot) = super::browser_tab(thread, tab, cx).map(|tab| tab.file_host) {
            if let Some(target) = slot.exact_target(id) {
                crate::browser_direct::exact_file::release_now(
                    page.as_ref(),
                    target.object(),
                    target.group(),
                );
            }
        }
        let _ = page.cancel_file_offer(id);
    }
}

#[cfg(feature = "automation")]
pub(crate) async fn fixture_choose(
    thread: &str,
    tab: &str,
    cx: &mut gpui_kit::AsyncApp,
) -> Result<(), String> {
    let (slot, id, target, path) = cx.update(
        |cx| -> Result<
            (
                Arc<BrowserFileHostSlot>,
                ChooserId,
                crate::browser_direct::exact_file::Target,
                String,
            ),
            String,
        > {
            let Some((page, slot, offer)) = current_offer(thread, tab, cx) else {
                return Err("there is no app file offer".into());
            };
            let Some(target) = slot.exact_target(offer.id) else {
                return Err("the app file offer is not an exact offer".into());
            };
            let root = staging_root().join("fixture");
            threadbear_core::private_file::dir(&root)
                .map_err(|_| "the fixture staging folder is unavailable".to_owned())?;
            let source = root.join(format!("fixture-{}.txt", std::process::id()));
            threadbear_core::private_file::write(&source, b"threadbear file-offer fixture\n")
                .map_err(|_| "the fixture file could not be written".to_owned())?;
            let file = threadbear_core::private_file::open_private(&source)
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
                target.deadline(),
            );
            if slot.approve_input(request).is_err() {
                crate::browser_direct::exact_file::release_now(
                    page.as_ref(),
                    target.object(),
                    target.group(),
                );
                let _ = page.cancel_file_offer(offer.id);
                let _ = std::fs::remove_file(&source);
                return Err("the fixture file was refused".into());
            }
            let grant = FileGrantKey::new(offer.id, ChooserOwner::Agent, handle.id());
            let Some(path) = slot.upload_path(grant) else {
                crate::browser_direct::exact_file::release_now(
                    page.as_ref(),
                    target.object(),
                    target.group(),
                );
                let _ = page.cancel_file_offer(offer.id);
                let _ = std::fs::remove_file(&source);
                return Err("the fixture file could not be staged".into());
            };
            let Some(target) = slot.take_exact(offer.id) else {
                let _ = page.cancel_file_offer(offer.id);
                slot.discard_exact(offer.id);
                let _ = std::fs::remove_file(&source);
                return Err("the exact offer disappeared".into());
            };
            let accepted = matches!(
                page.answer_exact_file_offer(offer.id, vec![handle]),
                Ok(threadbear_web::LiveChooserAnswer::Accepted { .. })
            );
            if !accepted {
                crate::browser_direct::exact_file::release_now(
                    page.as_ref(),
                    target.object(),
                    target.group(),
                );
                let _ = page.cancel_file_offer(offer.id);
                slot.discard_exact(offer.id);
                let _ = std::fs::remove_file(&source);
                return Err("the fixture offer was not accepted".into());
            }
            let _ = std::fs::remove_file(&source);
            Ok((slot, offer.id, target, path))
        },
    )?;
    if !slot.begin_assign(id) {
        slot.discard_exact(id);
        return Err("the exact offer is already being assigned".into());
    }
    let result = crate::browser_direct::exact_file::assign(&target, &[path], cx).await;
    if let Err(failure) = &result {
        if !failure.dispatched {
            cx.update(|_| slot.discard_exact(id));
        }
    }
    slot.finish_assign(id);
    result.map_err(|_| "the exact file assignment failed".to_owned())
}

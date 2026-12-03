// The local app side of the typed embedded Browser transport.
mod capture;
#[cfg(target_os = "macos")]
pub(crate) mod download;
#[cfg(target_os = "macos")]
mod environment;
#[cfg(target_os = "macos")]
pub(crate) mod exact_file;
#[cfg(target_os = "macos")]
mod file_offer;
#[cfg(target_os = "macos")]
mod full_capture;
#[cfg(target_os = "macos")]
mod full_page;
#[cfg(target_os = "macos")]
mod native_full_capture;
#[cfg(target_os = "macos")]
mod native_pointer;
#[cfg(target_os = "macos")]
mod pdf_artifact;
#[cfg(target_os = "macos")]
mod pdf_capture;
#[cfg(target_os = "macos")]
pub(crate) mod picture_in_picture;

use crate::app::Threadbear;
use crate::web_panels;
use crate::web_runtime;
use gpui_kit::{AnyWindowHandle, AsyncApp, Context};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::cell::{Cell, RefCell};
use std::collections::{HashMap, VecDeque};
use std::rc::Rc;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use threadbear_client::runner::Client;
use threadbear_web::PanelPage;

const SCRIPT: &str = concat!(
    "(() => {\n",
    include_str!("browser_direct/observe.js"),
    "\n",
    include_str!("browser_direct/input.js"),
    "\n",
    include_str!("browser_direct/control.js"),
    "\n})()",
);
const SCREENSHOT_GATE: &str = r#"globalThis.threadbearDirect?.({action:"screenshot"}) ?? null"#;
const IMAGE_LIMIT: usize = 2 * 1024 * 1024;
const OPEN_MAX_MS: u64 = 70_000;
#[cfg(target_os = "macos")]
const PDF_MAX_MS: u64 = 60_000;
const REPLY_MARGIN_MS: u64 = 1_000;
const MAX_WAITING_MUTATIONS: usize = 4;

struct PendingRequest {
    thread: String,
    cancelled: Rc<Cell<bool>>,
}

thread_local! {
    static PENDING: RefCell<HashMap<String, PendingRequest>> = RefCell::default();
    static SEEN: RefCell<HashMap<String, u64>> = RefCell::default();
}

pub(crate) fn cancel(id: &str) {
    PENDING.with(|requests| {
        if let Some(request) = requests.borrow().get(id) {
            request.cancelled.set(true);
        }
    });
}

pub(crate) fn cancel_thread(thread: &str) {
    PENDING.with(|requests| {
        for request in requests.borrow().values().filter(|r| r.thread == thread) {
            request.cancelled.set(true);
        }
    });
    #[cfg(target_os = "macos")]
    download::forget_thread(thread);
}

pub(crate) fn disconnect() {
    PENDING.with(|requests| {
        for request in requests.borrow().values() {
            request.cancelled.set(true);
        }
    });
    #[cfg(target_os = "macos")]
    download::forget_all();
}

#[derive(Clone, Debug)]
struct FrameHandle {
    tab: String,
    frame: String,
    document: String,
    parent: Option<String>,
    depth: usize,
    origin: String,
    epoch: u64,
}

impl FrameHandle {
    fn same_identity(&self, other: &Self) -> bool {
        self.tab == other.tab
            && self.frame == other.frame
            && self.document == other.document
            && self.parent == other.parent
            && self.depth == other.depth
            && self.origin == other.origin
            && self.epoch == other.epoch
    }
}

#[derive(Default)]
pub(crate) struct TabControl {
    pub(crate) closed: Cell<bool>,
    pub(crate) human: Cell<bool>,
    pub(crate) annotating: Cell<bool>,
    /// A typed highlight may be the only closed root in the document. It is
    /// still verified by browser-owned backend id before privacy accepts it.
    pub(crate) highlight: Cell<bool>,
    /// The human inspector is open for this exact tab. A separate gate from
    /// `human`: opening the inspector does not take control, and closing it
    /// must not leave the tab controlled.
    pub(crate) inspected: Cell<bool>,
    pub(crate) generation: Cell<u64>,
    busy: Cell<bool>,
    mutation: Cell<bool>,
    waiting: RefCell<VecDeque<String>>,
    uncertain: Cell<Option<u32>>,
    world: Cell<Option<(u32, i64)>>,
    loads: Cell<Option<u32>>,
    frame_sequence: Cell<u64>,
    frames: RefCell<HashMap<String, FrameHandle>>,
    frame_worlds: RefCell<HashMap<String, (String, i64)>>,
}

impl TabControl {
    pub(crate) fn set_human(&self, value: bool) {
        self.human.set(value);
        self.invalidate();
    }

    /// Opens or closes the inspector gate. Opening invalidates operations
    /// already waiting on this tab, so a queued page change cannot run under
    /// the inspector. It never touches `human`.
    pub(crate) fn set_inspected(&self, value: bool) {
        if self.inspected.replace(value) != value && value {
            self.invalidate();
        }
    }

    pub(crate) fn mutating(&self) -> bool {
        self.mutation.get() || self.uncertain.get().is_some()
    }

    /// Whether a command is actually in progress, including a read or a
    /// wait probe. A pending wait (not yet dispatched) is not active.
    pub(crate) fn active(&self) -> bool {
        self.busy.get()
    }

    pub(crate) fn observed_load(&self, loads: u32) {
        if self.loads.get() != Some(loads) {
            self.loads.set(Some(loads));
            self.frames.borrow_mut().clear();
            self.frame_worlds.borrow_mut().clear();
        }
        if self
            .uncertain
            .get()
            .is_some_and(|previous| previous != loads)
        {
            self.uncertain.set(None);
        }
    }

    pub(crate) fn invalidate(&self) {
        self.generation.set(self.generation.get().wrapping_add(1));
        self.waiting.borrow_mut().clear();
        self.frames.borrow_mut().clear();
        self.frame_worlds.borrow_mut().clear();
    }

    fn frame_handle(&self, token: &str, tab: &str) -> Option<FrameHandle> {
        self.frames
            .borrow()
            .get(token)
            .filter(|handle| handle.tab.as_str() == tab)
            .cloned()
    }

    fn frame_world(&self, frame: &str, document: &str) -> Option<i64> {
        self.frame_worlds
            .borrow()
            .get(frame)
            .filter(|(cached_document, _)| cached_document == document)
            .map(|(_, world)| *world)
    }

    fn remember_frame_world(&self, frame: &str, document: &str, world: i64) {
        self.frame_worlds
            .borrow_mut()
            .insert(frame.to_owned(), (document.to_owned(), world));
    }

    /// Swap in the handles from a complete frame read. A current identity keeps
    /// its token; a same-URL child replacement has a new loaderId, so it gets a
    /// new token and the old one is dropped. Nothing from a partial read is
    /// installed.
    fn remember_frames(&self, current: Vec<FrameHandle>) -> Vec<(String, FrameHandle)> {
        let current_frames: Vec<String> =
            current.iter().map(|handle| handle.frame.clone()).collect();
        let old = self.frames.borrow();
        let mut next = HashMap::new();
        let mut sequence = self.frame_sequence.get();
        let mut tokens = Vec::with_capacity(current.len());
        for handle in current {
            let existing = old
                .iter()
                .find(|(_, previous)| previous.same_identity(&handle))
                .map(|(token, _)| token.clone());
            let token = existing.unwrap_or_else(|| {
                sequence = sequence.wrapping_add(1).max(1);
                format!("frame-{sequence}")
            });
            next.insert(token.clone(), handle.clone());
            tokens.push((token, handle));
        }
        drop(old);
        self.frame_sequence.set(sequence);
        *self.frames.borrow_mut() = next;
        self.frame_worlds
            .borrow_mut()
            .retain(|frame, _| current_frames.iter().any(|id| id == frame));
        tokens
    }
}

#[derive(Clone, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
enum Command {
    List,
    #[serde(rename = "profiles", alias = "read_profiles", alias = "list_profiles")]
    Profiles,
    CreateProfile {
        label: String,
    },
    Open {
        url: String,
        #[serde(default)]
        isolated: bool,
        #[serde(rename = "profileId")]
        profile_id: Option<String>,
    },
    Navigate {
        url: String,
    },
    History {
        operation: History,
    },
    Snapshot,
    Observe,
    InspectElements {
        options: Value,
    },
    Highlight {
        #[serde(rename = "ref")]
        reference: String,
    },
    ClearHighlights,
    Diagnostics,
    #[cfg(target_os = "macos")]
    Environment {
        setting: environment::Request,
    },
    Dialog,
    AnswerDialog {
        #[serde(rename = "dialogId")]
        dialog_id: String,
        accepted: bool,
        text: Option<String>,
    },
    Wait {
        condition: WaitCondition,
        query: Option<String>,
        #[serde(rename = "timeoutMs")]
        timeout_ms: Option<u64>,
    },
    Click {
        #[serde(rename = "ref")]
        reference: String,
    },
    Fill {
        #[serde(rename = "ref")]
        reference: String,
        text: String,
    },
    InsertText {
        #[serde(rename = "ref")]
        reference: String,
        text: String,
    },
    Select {
        #[serde(rename = "ref")]
        reference: String,
        values: Vec<String>,
    },
    SetChecked {
        #[serde(rename = "ref")]
        reference: String,
        checked: bool,
    },
    Clear {
        #[serde(rename = "ref")]
        reference: String,
    },
    ScrollIntoView {
        #[serde(rename = "ref")]
        reference: String,
    },
    ScrollContainer {
        #[serde(rename = "ref")]
        reference: String,
        x: i32,
        y: i32,
    },
    Scroll {
        pixels: i32,
    },
    Screenshot,
    Capture {
        format: CaptureFormat,
        clip: Option<CaptureClip>,
    },
    CaptureFullPage,
    #[cfg(target_os = "macos")]
    CapturePdf,
    #[cfg(target_os = "macos")]
    NativePointer {
        #[serde(flatten)]
        pointer: native_pointer::Spec,
    },
    /// The typed app-offer request. The only agent path allowed to arm a
    /// file-input capability; `ref` is one fresh metadata-only snapshot ref.
    #[cfg(target_os = "macos")]
    FileOffer {
        #[serde(rename = "ref")]
        reference: String,
    },
    /// Start one app-owned transfer from a current snapshot link ref. There is
    /// deliberately no URL, path or byte-count field.
    #[cfg(target_os = "macos")]
    Download {
        #[serde(rename = "ref")]
        reference: String,
    },
    /// Pure status for one opaque receipt. It never saves or consumes.
    #[cfg(target_os = "macos")]
    DownloadStatus {
        #[serde(rename = "download")]
        download: String,
    },
    /// Explicit write: finalize one completed receipt and opaque artifact.
    #[cfg(target_os = "macos")]
    DownloadSave {
        #[serde(rename = "download")]
        download: String,
        #[serde(rename = "artifact")]
        artifact: String,
    },
    /// Cancel one opaque receipt on this exact page.
    #[cfg(target_os = "macos")]
    DownloadCancel {
        #[serde(rename = "download")]
        download: String,
    },
    Handoff,
}

impl Command {
    fn diagnostic_kind(&self) -> Option<&'static str> {
        match self {
            Self::Click { .. } | Self::SetChecked { .. } => Some("click"),
            #[cfg(target_os = "macos")]
            Self::FileOffer { .. } => Some("click"),
            Self::Fill { .. } | Self::InsertText { .. } | Self::Clear { .. } => Some("type"),
            Self::Select { .. } => Some("select"),
            Self::ScrollIntoView { .. } | Self::ScrollContainer { .. } | Self::Scroll { .. } => {
                Some("scroll")
            }
            _ => None,
        }
    }

    fn changes_page(&self) -> bool {
        #[cfg(target_os = "macos")]
        if matches!(
            self,
            Self::Environment { .. } | Self::NativePointer { .. } | Self::FileOffer { .. }
        ) {
            return true;
        }
        // Starting one download is a page action: resolve the link and hand
        // it to native only under the same blocked/uncertain/queued/handoff
        // gates as the other mutations. The pure status read and the
        // backend-only save/cancel stay outside that page gate.
        #[cfg(target_os = "macos")]
        if matches!(self, Self::Download { .. }) {
            return true;
        }
        matches!(
            self,
            Self::Navigate { .. }
                | Self::History { .. }
                | Self::Click { .. }
                | Self::Fill { .. }
                | Self::InsertText { .. }
                | Self::Select { .. }
                | Self::SetChecked { .. }
                | Self::Clear { .. }
                | Self::ScrollIntoView { .. }
                | Self::ScrollContainer { .. }
                | Self::Scroll { .. }
        )
    }
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
enum History {
    Back,
    Forward,
    Reload,
    ReloadWithoutCache,
    Stop,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum WaitCondition {
    Ready,
    Url,
    Text,
    Element,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
enum CaptureFormat {
    Png,
    Jpeg,
}

impl CaptureFormat {
    fn name(self) -> &'static str {
        match self {
            Self::Png => "png",
            Self::Jpeg => "jpeg",
        }
    }

    fn mime(self) -> &'static str {
        match self {
            Self::Png => "image/png",
            Self::Jpeg => "image/jpeg",
        }
    }

    fn picture_size(self, data: &str) -> Option<(u32, u32)> {
        use threadbear_core::folders::{base64_decode, picture_size};

        if data.len() > IMAGE_LIMIT {
            return None;
        }
        let bytes = base64_decode(data)?;
        let complete = match self {
            Self::Png => {
                bytes.starts_with(b"\x89PNG\r\n\x1a\n")
                    && bytes.ends_with(b"\0\0\0\0IEND\xaeB`\x82")
            }
            Self::Jpeg => bytes.starts_with(&[0xff, 0xd8]) && bytes.ends_with(&[0xff, 0xd9]),
        };
        let (width, height) = complete.then(|| picture_size(&bytes)).flatten()?;
        (width > 0
            && height > 0
            && width <= 8192
            && height <= 8192
            && u64::from(width) * u64::from(height) <= 16 * 1024 * 1024)
            .then_some((width, height))
    }
}

#[derive(Clone, Copy, Deserialize)]
struct CaptureClip {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

fn capture_parameters(command: &Command, stamp: &Value) -> Option<(CaptureFormat, Value)> {
    let (format, clip) = match command {
        Command::Screenshot => (CaptureFormat::Png, None),
        Command::Capture { format, clip } => (*format, *clip),
        _ => return None,
    };
    let mut params = json!({"format":format.name(),"captureBeyondViewport":false});
    if let Some(clip) = clip {
        let viewport = (stamp["width"].as_f64()?, stamp["height"].as_f64()?);
        let region =
            capture::capture_clip(viewport, Some((clip.x, clip.y, clip.width, clip.height)))?;
        let scroll = (stamp["x"].as_f64()?, stamp["y"].as_f64()?);
        let (x, y, width, height) = capture::document_clip(region, scroll)?;
        params["clip"] = json!({"x":x,"y":y,"width":width,"height":height,"scale":1});
    }
    Some((format, params))
}

fn captured_image(command: &Command, format: CaptureFormat, photo: Option<Value>) -> Option<Value> {
    let data = photo.as_ref()?.get("data")?.as_str()?;
    let (width, height) = format.picture_size(data)?;
    Some(match command {
        Command::Screenshot => json!({"status":"done","png":data}),
        _ => {
            json!({"status":"done","image":{"data":data,"mimeType":format.mime(),"width":width,"height":height}})
        }
    })
}

#[derive(Deserialize)]
struct Request {
    id: String,
    thread: String,
    tab: Option<String>,
    deadline: u64,
    #[serde(rename = "connectionSession")]
    session: u64,
    #[serde(skip)]
    client: Option<Arc<Client>>,
    #[serde(skip)]
    cancelled: Rc<Cell<bool>>,
    #[serde(flatten)]
    command: Command,
}

fn millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

impl Request {
    fn cancelled(&self) -> bool {
        self.cancelled.get()
            || self
                .client
                .as_ref()
                .and_then(|client| client.connected_session())
                != Some(self.session)
    }

    fn expired(&self) -> bool {
        self.cancelled() || millis() >= self.deadline
    }

    fn first_delivery(&self) -> bool {
        let now = millis();
        let budget = if matches!(
            self.command,
            Command::Open { .. } | Command::CaptureFullPage
        ) {
            OPEN_MAX_MS
        } else {
            #[cfg(target_os = "macos")]
            {
                if matches!(self.command, Command::CapturePdf) {
                    PDF_MAX_MS
                } else {
                    15_000
                }
            }
            #[cfg(not(target_os = "macos"))]
            {
                15_000
            }
        };
        if self.deadline <= now || self.deadline.saturating_sub(now) > budget || self.id.len() != 36
        {
            return false;
        }
        SEEN.with(|seen| {
            let mut seen = seen.borrow_mut();
            seen.retain(|_, deadline| *deadline > now);
            if seen.len() >= 2048 || seen.contains_key(&self.id) {
                return false;
            }
            seen.insert(self.id.clone(), self.deadline);
            true
        })
    }
}

struct Busy {
    control: Rc<TabControl>,
    page: Rc<PanelPage>,
}

impl Drop for Busy {
    fn drop(&mut self) {
        self.control.busy.set(false);
        self.control.mutation.set(false);
        self.page.block_browser_input(self.control.mutating());
    }
}

struct WaitingMutation<'a> {
    queue: &'a RefCell<VecDeque<String>>,
    id: &'a str,
}

impl Drop for WaitingMutation<'_> {
    fn drop(&mut self) {
        self.queue.borrow_mut().retain(|entry| entry != self.id);
    }
}

pub(crate) fn receive(app: &Threadbear, params: Value, cx: &mut Context<Threadbear>) {
    let Ok(mut request) = serde_json::from_value::<Request>(params) else {
        return;
    };
    request.client = Some(app.client.clone());
    if request.expired() || !request.first_delivery() {
        return;
    }
    let accepted = PENDING.with(|requests| {
        let mut requests = requests.borrow_mut();
        if requests.len() >= 24 || requests.contains_key(&request.id) {
            return false;
        }
        requests.insert(
            request.id.clone(),
            PendingRequest {
                thread: request.thread.clone(),
                cancelled: request.cancelled.clone(),
            },
        );
        true
    });
    if !accepted {
        return;
    }
    let client = app.client.clone();
    let window = app.main_window;
    cx.spawn(async move |_, cx| {
        let result = execute(&request, window, cx).await;
        window.update(cx, |_, window, _| window.refresh()).ok();
        PENDING.with(|requests| {
            requests.borrow_mut().remove(&request.id);
        });
        if request.expired() {
            // Nothing was reported to the caller. Keep an abandoned open from
            // occupying capacity if its connection or request went away.
            if let (Command::Open { .. }, Some(tab)) = (&request.command, result["tab"].as_str()) {
                cx.update(|cx| web_panels::browser_close(&request.thread, tab, cx));
            }
            return;
        }
        let _ = crate::RT
            .spawn(async move {
                client
                    .call_for_session(
                        request.session,
                        "desktop.browserComplete",
                        json!({"id":request.id,"result":result}),
                    )
                    .await
            })
            .await;
    })
    .detach();
}

async fn execute_without_tab(
    request: &Request,
    window: AnyWindowHandle,
    cx: &mut AsyncApp,
) -> Option<Value> {
    match &request.command {
        Command::Profiles => {
            Some(cx.update(|cx| match web_panels::named_profile_list(&request.thread, cx) {
                Ok(profiles) => json!({
                    "status": "done",
                    "profiles": profiles.into_iter().map(|(id, label)| json!({"id": id, "label": label})).collect::<Vec<_>>(),
                }),
                Err(_) => denied("Named Browser profiles are unavailable."),
            }))
        }
        Command::CreateProfile { label } => {
            Some(cx.update(|cx| {
                match web_panels::create_named_profile(&request.thread, label, cx) {
                    Ok((id, label)) => {
                        json!({"status":"done", "profile": {"id": id, "label": label}})
                    }
                    Err(reason) => denied(&reason),
                }
            }))
        }
        Command::List => {
            Some(cx.update(|cx| {
                let tabs: Vec<_> = web_panels::browser_tabs(&request.thread, cx)
                    .iter()
                    // The person's persistent ordinary profile is filtered
                    // before any page is fetched or any URL/title is exposed.
                    .filter(|tab| !tab.agent_private())
                    .map(|tab| {
                        let page = web_panels::browser_tab_page(&request.thread, &tab.id, cx);
                        json!({
                            "id": tab.id, "url": display_url(page.as_ref().map(|p| p.address()).filter(|a| !a.is_empty()).as_deref().unwrap_or(&tab.url)),
                            "title": page.map(|p| limited(&p.title(), 180)),
                            "human": tab.control.human.get(),
                        })
                    }).collect();
                let visible = web_panels::browser_selected(&request.thread, cx)
                    .filter(|id| {
                        web_panels::browser_tab(&request.thread, id, cx)
                            .is_some_and(|tab| !tab.agent_private())
                    })
                    .filter(|id| web_panels::browser_tab_page(&request.thread, id, cx).is_some_and(|page| !page.hidden()));
                json!({"status":"done", "visibleTab": visible, "tabs": tabs})
            }))
        }
        Command::Open {
            url,
            isolated,
            profile_id,
        } => {
            Some(open_browser(request, url, *isolated, profile_id.as_deref(), window, cx).await)
        }
        _ => None,
    }
}

async fn execute(request: &Request, window: AnyWindowHandle, cx: &mut AsyncApp) -> Value {
    if request.expired() {
        return denied("The command expired before it reached the app.");
    }
    if let Command::InsertText { reference, text } = &request.command {
        if let Err(reason) = validate_insert_text(reference, text) {
            return denied(&reason);
        }
    }
    if let Some(result) = execute_without_tab(request, window, cx).await {
        return result;
    }
    let Some(tab_id) = request.tab.as_deref() else {
        return denied("Specify an embedded tab ID.");
    };
    let Some(tab) = cx.update(|cx| web_panels::browser_tab(&request.thread, tab_id, cx)) else {
        return denied("That embedded tab is unavailable.");
    };
    // Provenance, not focus or handoff, decides this boundary. Refuse before
    // fetching the page so no private persistent-default data is read.
    if tab.agent_private() {
        return denied("That embedded tab is unavailable.");
    }
    let Some(page) = cx.update(|cx| web_panels::browser_tab_page(&request.thread, tab_id, cx))
    else {
        return denied("That embedded tab is unavailable.");
    };

    let control = &tab.control;
    #[cfg(target_os = "macos")]
    if !matches!(&request.command, Command::DownloadStatus { .. }) {
        download::reconcile(&request.thread, tab_id, &page);
    }
    control.observed_load(page.loads());
    // Only this exact tab, and only while its human inspector is open. The
    // inspector owns the page's DevTools session; an agent command would
    // share it, so the agent waits until the person closes it.
    if control.inspected.get() {
        return denied("The inspector is open for this tab.");
    }
    if matches!(request.command, Command::Dialog) {
        return json!({"status":"done","dialog":page.pending_dialog()});
    }
    if let Command::AnswerDialog {
        dialog_id,
        accepted,
        text,
    } = &request.command
    {
        return answer_dialog(
            request,
            &page,
            control,
            dialog_id,
            *accepted,
            text.clone(),
            cx,
        )
        .await;
    }
    if matches!(request.command, Command::Diagnostics) {
        if request.expired() || control.closed.get() || page.loading() || !web_url(&page.address())
        {
            return denied("The tab has no committed web page to inspect.");
        }
        return page
            .diagnostics()
            .map(|diagnostics| json!({"status":"done","diagnostics":diagnostics}))
            .unwrap_or_else(|| denied("Diagnostics are unavailable for this page."));
    }
    if let Command::Wait { timeout_ms, .. } = &request.command {
        return wait_for_page(request, control, &page, *timeout_ms, window, cx).await;
    }
    if matches!(request.command, Command::Handoff) {
        control.set_human(true);
        clear_direct_highlights(&page, control, cx).await;
        page.dismiss_dialog();
        window.update(cx, |_, window, _| window.refresh()).ok();
        while control.mutating() && !control.closed.get() && !request.expired() {
            cx.background_executor()
                .timer(Duration::from_millis(35))
                .await;
        }
        if control.closed.get() {
            return denied("The user closed the tab during handoff.");
        }
        if request.expired() {
            return json!({"status":"outcome_unknown","reason":"A previous mutation did not confirm before the handoff expired."});
        }
        return json!({"status":"done","tab":tab_id,"human":true});
    }
    if control.closed.get() || (request.command.changes_page() && blocked(control, &page)) {
        return denied("The user is using this tab or has taken control.");
    }
    if matches!(request.command, Command::Highlight { .. })
        && (blocked(control, &page) || control.uncertain.get().is_some())
    {
        return denied(
            "The user is using this tab or marking it, or an earlier action is unconfirmed.",
        );
    }
    if request.command.changes_page() && control.uncertain.get().is_some() {
        return denied(
            "A previous action is unconfirmed. Reload this tab before changing it again.",
        );
    }
    if request.command.changes_page() {
        if let Err(reason) = wait_for_mutation(request, control, &page, cx).await {
            return denied(reason);
        }
    } else if !control.waiting.borrow().is_empty() {
        return denied("This tab has a waiting browser action.");
    }
    if control.busy.replace(true) {
        return denied("This tab already has a command in progress.");
    }
    control.mutation.set(request.command.changes_page());
    page.block_browser_input(control.mutating());
    let _busy = Busy {
        control: control.clone(),
        page: page.clone(),
    };
    if !page.hidden() {
        let _ = window.update(cx, |_, window, _| window.refresh());
    }
    if request.command.changes_page() {
        // Mutations, native input and navigation must not carry our transient
        // closed root into their own document checks or captures.
        clear_direct_highlights(&page, control, cx).await;
    }
    #[cfg(target_os = "macos")]
    if let Command::NativePointer { pointer } = &request.command {
        return native_pointer::dispatch(request, &page, control, pointer, cx).await;
    }
    #[cfg(target_os = "macos")]
    if let Command::Environment { setting } = &request.command {
        return set_environment(request, &page, &tab, setting.clone(), cx).await;
    }
    #[cfg(target_os = "macos")]
    if let Command::FileOffer { reference } = &request.command {
        return file_offer::dispatch(
            request,
            &page,
            control,
            reference,
            tab.file_host.clone(),
            cx,
        )
        .await;
    }
    #[cfg(target_os = "macos")]
    if let Command::Download { reference } = &request.command {
        return download::start(request, page.clone(), control, reference, cx).await;
    }
    #[cfg(target_os = "macos")]
    if let Command::DownloadStatus { download } = &request.command {
        return download::status(request, &page, download);
    }
    #[cfg(target_os = "macos")]
    if let Command::DownloadSave { download, artifact } = &request.command {
        return download::save(request, &page, download, artifact);
    }
    #[cfg(target_os = "macos")]
    if let Command::DownloadCancel { download } = &request.command {
        return download::cancel(request, &page, download);
    }
    if let Command::Navigate { url } = &request.command {
        if !web_url(url) {
            return denied("Use an HTTP or HTTPS URL without credentials.");
        }
        page.begin_direct_action();
        return if cx.update(|cx| web_panels::navigate_browser_tab(&request.thread, tab_id, url, cx))
        {
            control.world.set(None);
            json!({"status":"done","tab":tab_id,"navigating":true})
        } else {
            denied("The tab closed before navigation.")
        };
    }
    if let Command::History { operation } = &request.command {
        return browser_history(*operation, tab_id, control, &page);
    }
    let (generation, start) = (page.loads(), millis());
    let result = page_command(request, &page, control, cx).await;
    if let Some(kind) = request.command.diagnostic_kind() {
        page.record_diagnostic_action(
            generation,
            kind,
            start,
            result["status"].as_str().unwrap_or(""),
        );
    }
    result
}

#[cfg(target_os = "macos")]
async fn set_environment(
    request: &Request,
    page: &PanelPage,
    tab: &web_panels::BrowserTab,
    setting: environment::Request,
    cx: &AsyncApp,
) -> Value {
    use futures::{pin_mut, FutureExt};

    let control = &tab.control;
    if request.expired()
        || control.closed.get()
        || page.loading()
        || !web_url(&page.address())
        || page.environment().capture_count() != 0
    {
        return denied("The tab is not ready for an environment change.");
    }
    // Only a temporary Browser tab has a CEF context of its own. A named
    // profile can be shared by another tab, and the ordinary context is
    // shared already, so both stay on the refusing scope.
    let scope = if tab.isolated && tab.profile_id().is_none() {
        environment::PageZoomScope::PerPage
    } else {
        environment::PageZoomScope::Shared
    };
    let change = environment::execute_in_scope(page, page.environment(), setting, scope).fuse();
    let timeout = cx
        .background_executor()
        .timer(Duration::from_secs(5))
        .fuse();
    pin_mut!(change, timeout);
    let result = match futures::select_biased! { result = change => Some(result), _ = timeout => None }
    {
        Some(result) => result,
        None => {
            return json!({"status":"outcome_unknown","reason":"The environment did not confirm its full change before the deadline."});
        }
    };
    match result {
        Ok(
            response @ (environment::Response::Applied { .. }
            | environment::Response::Unchanged { .. }),
        ) => {
            if control.closed.get() || request.expired() {
                json!({"status":"outcome_unknown","reason":"The tab closed or the environment change expired before it was confirmed."})
            } else {
                response.json()
            }
        }
        Ok(environment::Response::Deferred { .. }) => denied("The tab is capturing an image."),
        Err(environment::Failure::NotExecuted(reason)) => denied(&limited(&reason, 400)),
        Err(environment::Failure::PartlyApplied { reason, .. }) => {
            json!({"status":"outcome_unknown","reason":limited(&reason, 400)})
        }
    }
}

async fn answer_dialog(
    request: &Request,
    page: &PanelPage,
    control: &TabControl,
    id: &str,
    accepted: bool,
    text: Option<String>,
    cx: &AsyncApp,
) -> Value {
    if request.expired() || control.closed.get() || blocked(control, page) {
        return denied("The Browser no longer owns this dialog.");
    }
    let loads = page.loads();
    if !page.answer_dialog(id, accepted, text) {
        return denied("That dialog is no longer pending or does not accept that answer.");
    }
    if control.uncertain.get() == Some(loads)
        && devtools(
            page,
            "Runtime.evaluate",
            json!({"expression":"true","returnByValue":true}),
            cx,
        )
        .await
        .is_some()
        && page.loads() == loads
    {
        control.uncertain.set(None);
    }
    json!({"status":"done"})
}

fn browser_history(operation: History, tab: &str, control: &TabControl, page: &PanelPage) -> Value {
    let action: fn(&PanelPage) = match operation {
        History::Back if page.can_go_back() => PanelPage::go_back,
        History::Forward if page.can_go_forward() => PanelPage::go_forward,
        History::Back | History::Forward => {
            return denied("This tab has no more history in that direction.")
        }
        History::Reload => PanelPage::reload_current,
        History::ReloadWithoutCache => PanelPage::reload_without_cache,
        History::Stop => PanelPage::stop_loading,
    };
    control.invalidate();
    control.world.set(None);
    page.begin_direct_action();
    action(page);
    json!({"status":"done","tab":tab})
}

async fn wait_for_page(
    request: &Request,
    control: &Rc<TabControl>,
    page: &Rc<PanelPage>,
    timeout_ms: Option<u64>,
    window: AnyWindowHandle,
    cx: &mut AsyncApp,
) -> Value {
    use futures::{pin_mut, FutureExt};

    let end = millis()
        .saturating_add(timeout_ms.unwrap_or(5_000).clamp(100, 9_000))
        .min(request.deadline.saturating_sub(REPLY_MARGIN_MS));
    loop {
        if request.expired() || control.closed.get() || control.inspected.get() {
            return denied("The tab changed or the inspector opened while waiting.");
        }
        if millis() >= end {
            return json!({"status":"done","matched":false});
        }
        if !page.loading() && !control.busy.get() && control.waiting.borrow().is_empty() {
            control.busy.set(true);
            let _busy = Busy {
                control: control.clone(),
                page: page.clone(),
            };
            if !page.hidden() {
                let _ = window.update(cx, |_, window, _| window.refresh());
            }
            // Bound the whole probe, even if one of its CEF reads never replies.
            let probe = page_command(request, page, control, cx).fuse();
            let deadline = cx
                .background_executor()
                .timer(Duration::from_millis(end.saturating_sub(millis())))
                .fuse();
            pin_mut!(probe, deadline);
            let matched = futures::select_biased! {
                value = probe => value["matched"].as_bool(),
                _ = deadline => None,
            };
            if matched == Some(true) && !request.expired() && !control.closed.get() {
                return json!({"status":"done","matched":true});
            }
        }
        cx.background_executor()
            .timer(Duration::from_millis(end.saturating_sub(millis()).min(100)))
            .await;
    }
}

// Like T3 preview SessionControl at 46c0db9b, capture ownership at entry
// and recheck it before taking the first slot in the per-tab queue.
async fn wait_for_mutation(
    request: &Request,
    control: &TabControl,
    page: &Rc<PanelPage>,
    cx: &mut AsyncApp,
) -> Result<(), &'static str> {
    let (epoch, inputs, loads, address) = (
        control.generation.get(),
        page.input_count(),
        page.loads(),
        page.address(),
    );
    {
        let mut queue = control.waiting.borrow_mut();
        if queue.len() >= MAX_WAITING_MUTATIONS {
            return Err("This tab has too many queued actions.");
        }
        queue.push_back(request.id.clone());
    }
    let _waiting = WaitingMutation {
        queue: &control.waiting,
        id: &request.id,
    };
    loop {
        if request.expired()
            || millis().saturating_add(REPLY_MARGIN_MS) >= request.deadline
            || control.closed.get()
            || control.generation.get() != epoch
            || control.uncertain.get().is_some()
            || blocked(control, page)
            || page.input_count() != inputs
            || page.loads() != loads
            || page.address() != address
        {
            return Err("The tab changed before this queued action could start.");
        }
        if !control.busy.get() && control.waiting.borrow().front() == Some(&request.id) {
            let same = request.tab.as_deref().is_some_and(|id| {
                cx.update(|cx| {
                    web_panels::browser_tab_page(&request.thread, id, cx)
                        .is_some_and(|current| Rc::ptr_eq(&current, page))
                })
            });
            return if same {
                Ok(())
            } else {
                Err("The page for this queued action is no longer available.")
            };
        }
        cx.background_executor()
            .timer(Duration::from_millis(25))
            .await;
    }
}

async fn open_browser(
    request: &Request,
    url: &str,
    isolated: bool,
    profile_id: Option<&str>,
    window: AnyWindowHandle,
    cx: &mut AsyncApp,
) -> Value {
    if !web_url(url) {
        return denied("Use an HTTP or HTTPS URL without credentials.");
    }
    if isolated && profile_id.is_some() {
        return denied("Open a named Browser profile or a temporary tab, not both.");
    }
    if let Some(profile) = profile_id {
        // Validate named metadata before starting Chromium. A corrupt named
        // file must fail only this named request.
        if let Err(reason) =
            cx.update(|cx| web_panels::named_profile_validate(&request.thread, profile, cx))
        {
            return denied(&reason);
        }
    }
    if cx.update(|cx| web_panels::browser_at_capacity(cx)) {
        return denied("The open Browser tab limit has been reached.");
    }
    // The Engine owns one start per app. Concurrent requests wait on that
    // same state and only allocate their own tabs once it reports ready.
    loop {
        if request.expired() || millis().saturating_add(REPLY_MARGIN_MS) >= request.deadline {
            return denied("Chromium was not ready in time. No tab was created.");
        }
        match cx.update(web_runtime::ensure_browser_engine) {
            Ok(true) => break,
            Ok(false) => {
                cx.background_executor()
                    .timer(Duration::from_millis(50))
                    .await;
            }
            Err(reason) => return denied(reason),
        }
    }
    #[cfg(target_os = "macos")]
    if let Some(profile) = profile_id {
        return open_named_browser(request, profile, url, window, cx).await;
    }
    #[cfg(not(target_os = "macos"))]
    if profile_id.is_some() {
        return denied("Named Browser profiles are unavailable on this platform.");
    }
    window
        .update(cx, |_, window, cx| {
            if request.expired() {
                return denied("The open was cancelled before creating a tab.");
            }
            web_panels::open_background_browser(&request.thread, url, isolated, window, cx)
                .map(|tab| json!({"status":"done","tab":tab.id}))
                .unwrap_or_else(denied)
        })
        .unwrap_or_else(|_| denied("The Browser's window is unavailable."))
}

/// Waits for one named context's initialization and then makes its page. The
/// context's own callback resolves readiness; this loop only adds the agent's
/// deadline and cancellation, so it never blocks the GPUI or CEF UI loop.
#[cfg(target_os = "macos")]
async fn open_named_browser(
    request: &Request,
    profile: &str,
    url: &str,
    window: AnyWindowHandle,
    cx: &mut AsyncApp,
) -> Value {
    if request.expired() {
        return denied("The open was cancelled before creating a tab.");
    }
    let pending = window.update(cx, |_, window, cx| {
        web_panels::begin_named_browser(&request.thread, profile, url, window, cx)
    });
    let mut pending = match pending {
        Ok(Ok(pending)) => pending,
        Ok(Err(reason)) => return denied(&reason),
        Err(_) => return denied("The Browser's window is unavailable."),
    };
    let Some(ready) = pending.take_ready() else {
        cx.update(|cx| web_panels::abandon_named_browser(pending, cx));
        return denied("The named Browser profile is unavailable.");
    };
    let deadline = std::time::Instant::now()
        .checked_add(Duration::from_millis(
            request
                .deadline
                .saturating_sub(millis())
                .saturating_sub(REPLY_MARGIN_MS),
        ))
        .unwrap_or_else(std::time::Instant::now);
    let outcome = wait_named_context(ready, deadline, || request.cancelled(), cx).await;
    match outcome {
        NamedWait::Ready => {
            if request.cancelled() {
                cx.update(|cx| web_panels::abandon_named_browser(pending, cx));
                return denied(
                    "The open was cancelled before Chromium started the named Browser profile. No page was opened.",
                );
            }
            if millis().saturating_add(REPLY_MARGIN_MS) >= request.deadline {
                cx.update(|cx| web_panels::abandon_named_browser(pending, cx));
                return denied(
                    "Chromium didn't finish starting the named Browser profile in time. No page was opened.",
                );
            }
            match window.update(cx, |_, window, cx| {
                web_panels::finish_named_browser(&pending, window, cx)
            }) {
                Ok(Ok(tab)) => json!({"status":"done","tab":tab.id}),
                Ok(Err(reason)) => {
                    cx.update(|cx| web_panels::abandon_named_browser(pending, cx));
                    denied(&reason)
                }
                Err(_) => {
                    cx.update(|cx| web_panels::abandon_named_browser(pending, cx));
                    denied("The Browser's window is unavailable.")
                }
            }
        }
        NamedWait::Failed => {
            cx.update(|cx| web_panels::abandon_named_browser(pending, cx));
            denied(
                "Chromium couldn't finish starting the named Browser profile. No page was opened.",
            )
        }
        NamedWait::TimedOut => {
            cx.update(|cx| web_panels::abandon_named_browser(pending, cx));
            denied("Chromium didn't finish starting the named Browser profile in time. No page was opened.")
        }
        NamedWait::Cancelled => {
            cx.update(|cx| web_panels::abandon_named_browser(pending, cx));
            denied("The open was cancelled before Chromium started the named Browser profile. No page was opened.")
        }
    }
}

#[cfg(target_os = "macos")]
enum NamedWait {
    Ready,
    Failed,
    TimedOut,
    Cancelled,
}

/// Polls the shared readiness future, with a sleep between cancellation
/// checks. The future itself is woken by CEF's initialized callback; the timer
/// only lets an agent deadline or disconnect end the wait.
#[cfg(target_os = "macos")]
async fn wait_named_context(
    ready: impl std::future::Future<Output = Result<(), threadbear_web::ProfileHostError>>,
    deadline: std::time::Instant,
    cancelled: impl Fn() -> bool,
    cx: &AsyncApp,
) -> NamedWait {
    futures::pin_mut!(ready);
    loop {
        if cancelled() {
            return NamedWait::Cancelled;
        }
        if std::time::Instant::now() >= deadline {
            return NamedWait::TimedOut;
        }
        let timer = cx.background_executor().timer(Duration::from_millis(50));
        futures::pin_mut!(timer);
        match futures::future::select(ready.as_mut(), timer).await {
            futures::future::Either::Left((Ok(()), _)) => return NamedWait::Ready,
            futures::future::Either::Left((Err(_), _)) => return NamedWait::Failed,
            futures::future::Either::Right((_, _)) => {}
        }
    }
}

fn blocked(control: &TabControl, page: &PanelPage) -> bool {
    control.human.get()
        || control.annotating.get()
        || control.inspected.get()
        || page.has_keyboard()
}

/// Handoff, picking and replacement must not leave an agent outline over the
/// person's page. The renderer owns the closed-root cleanup; this asks the
/// current world to drop it before control changes hands.
pub(crate) async fn clear_direct_highlights(page: &PanelPage, control: &TabControl, cx: &AsyncApp) {
    if !control.highlight.get() {
        return;
    }
    let Some((generation, world)) = control.world.get() else {
        return;
    };
    if generation != page.loads() {
        control.highlight.set(false);
        return;
    }
    if eval_timeout(
        page,
        world,
        r#"globalThis.threadbearDirect?.({action:"clear_highlights"}) ?? null"#,
        cx,
        Duration::from_millis(500),
    )
    .await
    .is_some()
    {
        control.highlight.set(false);
    }
}

fn page_command_args(request: &Request, epoch: u64, address: &str) -> Option<Value> {
    Some(match &request.command {
        Command::Snapshot => json!({"action":"snapshot","id":request.id,"epoch":epoch}),
        Command::Observe => json!({
            "action":"observe","id":request.id,"epoch":epoch,"includeShadow":true,
        }),
        Command::InspectElements { options } => {
            json!({"action":"inspect_elements","options":options,"epoch":epoch})
        }
        Command::Highlight { reference } => {
            json!({"action":"highlight","ref":reference,"epoch":epoch})
        }
        Command::ClearHighlights => json!({"action":"clear_highlights"}),
        Command::Wait {
            condition, query, ..
        } => {
            json!({"action":"probe_wait","id":request.id,"epoch":epoch,
                "condition":condition,"query":query,"url":display_url(address)})
        }
        Command::Click { reference } => json!({"action":"click","ref":reference,"epoch":epoch}),
        Command::Fill { reference, text } => {
            json!({"action":"fill","ref":reference,"text":text,"epoch":epoch})
        }
        Command::InsertText { reference, text } => {
            let text = text.replace("\r\n", "\n").replace('\r', "\n");
            json!({"action":"insert_text","ref":reference,"text":text,"epoch":epoch})
        }
        Command::Select { reference, values } => {
            json!({"action":"select","ref":reference,"values":values,"epoch":epoch})
        }
        Command::SetChecked { reference, checked } => {
            json!({"action":"set_checked","ref":reference,"checked":checked,"epoch":epoch})
        }
        Command::Clear { reference } => json!({"action":"clear","ref":reference,"epoch":epoch}),
        Command::ScrollIntoView { reference } => {
            json!({"action":"scroll_into_view","ref":reference,"epoch":epoch})
        }
        Command::ScrollContainer { reference, x, y } => {
            json!({"action":"scroll_container","ref":reference,"x":x,"y":y,"epoch":epoch})
        }
        Command::Scroll { pixels } => json!({"action":"scroll","pixels":pixels}),
        Command::Screenshot | Command::Capture { .. } | Command::CaptureFullPage => {
            json!({"action":"screenshot"})
        }
        #[cfg(target_os = "macos")]
        Command::CapturePdf => json!({"action":"screenshot"}),
        _ => return None,
    })
}

fn page_command_read_kind(request: &Request) -> (bool, bool) {
    let reads_document = matches!(
        request.command,
        Command::Snapshot
            | Command::Observe
            | Command::InspectElements { .. }
            | Command::Highlight { .. }
            | Command::Wait {
                condition: WaitCondition::Text | WaitCondition::Element,
                ..
            }
    );
    #[cfg(target_os = "macos")]
    let takes_picture = matches!(
        request.command,
        Command::Screenshot
            | Command::Capture { .. }
            | Command::CaptureFullPage
            | Command::CapturePdf
    );
    #[cfg(not(target_os = "macos"))]
    let takes_picture = matches!(
        request.command,
        Command::Screenshot | Command::Capture { .. } | Command::CaptureFullPage
    );
    (reads_document, takes_picture)
}

/// The exact page/document/input generation a page command was dispatched
/// against. The capture paths already use the same shape.
struct PageReadScope<'a> {
    request: &'a Request,
    page: &'a PanelPage,
    control: &'a TabControl,
    epoch: u64,
    loads: u32,
    address: &'a str,
    inputs: u64,
}

impl PageReadScope<'_> {
    fn current(&self) -> bool {
        !self.request.expired()
            && !self.control.closed.get()
            && self.page.loads() == self.loads
            && self.page.address().as_str() == self.address
    }
}

async fn page_command(
    request: &Request,
    page: &PanelPage,
    control: &TabControl,
    cx: &AsyncApp,
) -> Value {
    if page.loading() || !web_url(&page.address()) {
        return denied("Wait for the HTTP(S) page to finish loading.");
    }
    let epoch = control.generation.get();
    let inputs = page.input_count();
    let loads = page.loads();
    let address = page.address();
    let scope = PageReadScope {
        request,
        page,
        control,
        epoch,
        loads,
        address: &address,
        inputs,
    };
    let reference_bound = matches!(request.command, Command::Highlight { .. });
    let safe_to_dispatch = || {
        scope.current()
            && (!(reference_bound || request.command.changes_page())
                || (epoch == control.generation.get()
                    && inputs == page.input_count()
                    && !blocked(control, page)))
    };

    let existing = control
        .world
        .get()
        .filter(|(generation, _)| *generation == loads);
    let world = if let Some((_, id)) = existing {
        id
    } else {
        let Some(id) = create_world(page, cx).await else {
            return denied("The page's execution context is unavailable.");
        };
        if !safe_to_dispatch() {
            return denied("The tab changed before dispatch.");
        }
        if eval(page, id, SCRIPT, cx).await.is_none() {
            return denied("The page's execution context closed.");
        }
        control.world.set(Some((loads, id)));
        id
    };
    if !safe_to_dispatch() {
        return denied("The tab changed or the user took control before dispatch.");
    }

    let (reads_document, takes_picture) = page_command_read_kind(request);
    let checks_dom = reads_document || takes_picture;
    if checks_dom {
        // A direct read or capture must not inherit the agent's own transient
        // closed root. Remove only our mark, then use the strict walk.
        clear_direct_highlights(page, control, cx).await;
        if !known_document(page, cx).await {
            return denied(
                "The page has a closed component or its document could not be safely inspected.",
            );
        }
    }
    if !safe_to_dispatch() {
        return denied("The tab changed before dispatch.");
    }
    if let Command::InspectElements { options } = &request.command {
        if options["operation"].as_str() == Some("frames") {
            return observe_child_frames(request, page, control, cx, epoch, loads, &address).await;
        }
        if let Some(frame_ref) = options["frameRef"].as_str() {
            return inspect_child_frame(&scope, cx, frame_ref, options).await;
        }
    }
    let Some(mut args) = page_command_args(request, epoch, &address) else {
        return denied("Unsupported command.");
    };
    if request.command.changes_page() {
        page.begin_direct_action();
    }
    if request.command.changes_page() || matches!(request.command, Command::Highlight { .. }) {
        args["deadline"] = request.deadline.min(millis().saturating_add(3500)).into();
    }
    let call = format!("globalThis.threadbearDirect?.({args}) ?? null");
    let Some(result) = eval(page, world, &call, cx)
        .await
        .filter(|value| value.is_object())
    else {
        control.world.set(None);
        return if request.command.changes_page() {
            if page.pending_dialog().is_some() {
                control.uncertain.set(Some(loads));
                return json!({"status":"outcome_unknown","reason":"The page opened a dialog. Inspect it before retrying the action."});
            }
            // This follows the earlier evaluation in the same execution
            // context. It proves the renderer can respond before another
            // mutation starts; otherwise a new document is needed.
            if !control.closed.get()
                && page.loads() == loads
                && eval(page, world, "true", cx).await.is_none()
            {
                control.uncertain.set(Some(loads));
            }
            json!({"status":"outcome_unknown","reason":"The renderer stopped responding after dispatch."})
        } else {
            denied("The renderer stopped responding.")
        };
    };
    if matches!(request.command, Command::Highlight { .. }) && result["status"] == "done" {
        // The renderer just created its own root. Prove that exact object
        // before the privacy walk; the flag lets the cleanup path retry.
        control.highlight.set(true);
    }
    let document_ok = if matches!(request.command, Command::Highlight { .. }) {
        highlight_known_document(&scope, cx, world).await
    } else {
        known_document(page, cx).await
    };
    if reads_document && !document_ok {
        if matches!(request.command, Command::Highlight { .. }) {
            clear_direct_highlights(page, control, cx).await;
        }
        return denied("The page changed or could not be safely inspected.");
    }
    if !scope.current() {
        if matches!(request.command, Command::Highlight { .. }) {
            clear_direct_highlights(page, control, cx).await;
        }
        if !request.command.changes_page() {
            return denied("The page changed while it was being read.");
        }
    }
    if matches!(request.command, Command::Highlight { .. })
        && (epoch != control.generation.get()
            || inputs != page.input_count()
            || blocked(control, page))
    {
        clear_direct_highlights(page, control, cx).await;
        return denied("The page changed before the highlight could be shown.");
    }
    let result = match &request.command {
        Command::Highlight { reference } => {
            if result["status"] != "done" {
                return denied(
                    result["reason"]
                        .as_str()
                        .unwrap_or("The highlight was refused."),
                );
            }
            let Some(highlighted_ref) = result["ref"].as_str() else {
                return denied("The highlight did not name its exact ref.");
            };
            if highlighted_ref != reference {
                return denied("The highlight named a different ref.");
            }
            let Some(expires_at) = result["expiresAt"].as_u64() else {
                return denied("The highlight did not report its bounded lifetime.");
            };
            let now = millis();
            if expires_at <= now || expires_at > now.saturating_add(6_000) {
                return denied("The highlight did not report a bounded lifetime.");
            }
            json!({
                "status": "done",
                "ref": highlighted_ref,
                "label": limited(result["label"].as_str().unwrap_or(""), 120),
                "expiresAt": expires_at,
            })
        }
        Command::ClearHighlights => {
            if result["status"] != "done" {
                return denied(
                    result["reason"]
                        .as_str()
                        .unwrap_or("The highlight could not be cleared."),
                );
            }
            control.highlight.set(false);
            let cleared = result["cleared"].as_u64().unwrap_or(0).min(6);
            json!({"status": "done", "cleared": cleared})
        }
        _ => result,
    };
    finish_capture(&scope, cx, world, takes_picture, result).await
}

async fn finish_capture(
    scope: &PageReadScope<'_>,
    cx: &AsyncApp,
    world: i64,
    takes_picture: bool,
    result: Value,
) -> Value {
    if takes_picture && result["status"] == "done" {
        #[cfg(target_os = "macos")]
        if matches!(scope.request.command, Command::CapturePdf) {
            let capture = pdf_capture::CapturePdf {
                request: scope.request,
                page: scope.page,
                control: scope.control,
                epoch: scope.epoch,
                inputs: scope.inputs,
                loads: scope.loads,
                address: scope.address,
                hidden: scope.page.hidden(),
                muted: scope.page.muted(),
            };
            return capture.run(cx).await;
        }
        #[cfg(target_os = "macos")]
        if matches!(scope.request.command, Command::CaptureFullPage) {
            let capture = full_page::CapturePage {
                request: scope.request,
                page: scope.page,
                control: scope.control,
                world,
                epoch: scope.epoch,
                inputs: scope.inputs,
                loads: scope.loads,
                address: scope.address,
            };
            return capture.run(result, cx).await;
        }
        let Some((format, params)) = capture_parameters(&scope.request.command, &result) else {
            return denied("The requested image region is outside the viewport.");
        };
        #[cfg(target_os = "macos")]
        let Ok(lease) = environment::CaptureLease::begin_at(
            scope.page.environment(),
            scope.page.environment_layout(),
        ) else {
            return denied("The page's viewport is changing.");
        };
        let photo = devtools(scope.page, "Page.captureScreenshot", params, cx).await;
        if !known_document(scope.page, cx).await {
            return denied("The page changed or could not be safely inspected.");
        }
        let check = eval(scope.page, world, SCREENSHOT_GATE, cx).await;
        if !scope.current()
            || scope.epoch != scope.control.generation.get()
            || scope.inputs != scope.page.input_count()
            || check.as_ref() != Some(&result)
        {
            return denied("The page changed during capture.");
        }
        #[cfg(target_os = "macos")]
        if !lease
            .finish_at(scope.page.environment_layout())
            .is_ok_and(|capture| capture.valid)
        {
            return denied("The Browser pane changed during capture.");
        }
        return captured_image(&scope.request.command, format, photo)
            .unwrap_or_else(|| denied("The image was unavailable or too large."));
    }
    result
}

const MAX_OBSERVED_FRAMES: usize = 8;
const MAX_OBSERVED_FRAME_DEPTH: usize = 4;
const FRAME_DEVTOOLS_MS: u64 = 2_000;

#[derive(Clone, Debug)]
struct FrameNode {
    id: String,
    parent: Option<String>,
    document: String,
    origin: String,
    depth: usize,
    unreachable: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct FrameRefusals {
    cross_origin: usize,
    opaque_origin: usize,
    invisible: usize,
    closed_shadow: usize,
    unavailable: usize,
    too_deep: usize,
    too_many: usize,
}

impl FrameRefusals {
    fn json(&self) -> Value {
        json!({
            "crossOrigin": self.cross_origin,
            "opaqueOrigin": self.opaque_origin,
            "invisible": self.invisible,
            "closedShadow": self.closed_shadow,
            "unavailable": self.unavailable,
            "tooDeep": self.too_deep,
            "tooMany": self.too_many,
        })
    }
}

#[derive(Clone, Debug)]
struct FrameTree {
    root: FrameNode,
    children: Vec<FrameNode>,
    refused: FrameRefusals,
}

struct FrameObservation {
    handle: FrameHandle,
    text: String,
    roles: Value,
    truncated: bool,
}

fn origin_supported(origin: &str) -> bool {
    (origin.starts_with("http://") || origin.starts_with("https://"))
        && !origin
            .chars()
            .any(|ch| ch.is_control() || ch.is_whitespace())
}

fn frame_node(value: &Value, parent: Option<String>, depth: usize) -> Option<FrameNode> {
    let frame = value.get("frame")?;
    Some(FrameNode {
        id: frame["id"].as_str()?.to_owned(),
        parent,
        document: frame["loaderId"].as_str()?.to_owned(),
        origin: frame["securityOrigin"]
            .as_str()
            .unwrap_or_default()
            .to_owned(),
        depth,
        unreachable: frame["unreachableUrl"]
            .as_str()
            .is_some_and(|url| !url.is_empty()),
    })
}

fn collect_child_frames(
    value: &Value,
    parent: &str,
    depth: usize,
    top_origin: &str,
    tree: &mut FrameTree,
) {
    let children = value
        .get("childFrames")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    for child in children {
        if tree.children.len() >= MAX_OBSERVED_FRAMES {
            tree.refused.too_many += 1;
            continue;
        }
        if depth > MAX_OBSERVED_FRAME_DEPTH {
            tree.refused.too_deep += 1;
            continue;
        }
        let Some(node) = frame_node(child, Some(parent.to_owned()), depth) else {
            tree.refused.unavailable += 1;
            continue;
        };
        // Page.getFrameTree only walks LocalFrame children (Chromium 156,
        // inspector_page_agent.cc BuildObjectForFrameTree). A child with a
        // different securityOrigin is still refused rather than read, and an
        // OOPIF is absent from this tree entirely.
        if node.id.is_empty()
            || node.document.is_empty()
            || node.id == node.document
            || !origin_supported(&node.origin)
        {
            tree.refused.opaque_origin += 1;
            continue;
        }
        if node.origin != top_origin {
            tree.refused.cross_origin += 1;
            continue;
        }
        if node.unreachable {
            tree.refused.unavailable += 1;
            continue;
        }
        tree.children.push(node.clone());
        collect_child_frames(child, &node.id, depth + 1, top_origin, tree);
    }
}

fn parse_frame_tree(value: &Value) -> Option<FrameTree> {
    let root_value = value.get("frameTree")?;
    let root = frame_node(root_value, None, 0)?;
    if root.id.is_empty()
        || root.document.is_empty()
        || root.id == root.document
        || !origin_supported(&root.origin)
    {
        return None;
    }
    let mut tree = FrameTree {
        root: root.clone(),
        children: Vec::new(),
        refused: FrameRefusals::default(),
    };
    collect_child_frames(root_value, &root.id, 1, &root.origin, &mut tree);
    Some(tree)
}

#[cfg(test)]
#[test]
fn cdp_frame_tree_has_nested_frame_descriptors() {
    let result = json!({"frameTree": {
        "frame": {"id": "root", "loaderId": "root-loader", "securityOrigin": "https://example.test"},
        "childFrames": [
            {"frame": {"id": "same", "loaderId": "same-loader", "securityOrigin": "https://example.test"}},
            {"frame": {"id": "other", "loaderId": "other-loader", "securityOrigin": "https://other.test"}}
        ]
    }});
    let Some(tree) = parse_frame_tree(&result) else {
        panic!("expected a CDP frame tree");
    };
    assert_eq!(tree.root.id, "root");
    assert_eq!(tree.children.len(), 1);
    assert_eq!(tree.children[0].parent.as_deref(), Some("root"));
    assert_eq!(tree.children[0].document, "same-loader");
    assert_eq!(tree.refused.cross_origin, 1);
}

fn frame_signature(tree: &FrameTree) -> Vec<(String, String, Option<String>, usize, String, bool)> {
    std::iter::once((
        tree.root.id.clone(),
        tree.root.document.clone(),
        None,
        tree.root.depth,
        tree.root.origin.clone(),
        tree.root.unreachable,
    ))
    .chain(tree.children.iter().map(|node| {
        (
            node.id.clone(),
            node.document.clone(),
            node.parent.clone(),
            node.depth,
            node.origin.clone(),
            node.unreachable,
        )
    }))
    .collect()
}

async fn read_frame_tree(page: &PanelPage, cx: &AsyncApp) -> Option<FrameTree> {
    let value = devtools_timeout(
        page,
        "Page.getFrameTree",
        json!({}),
        cx,
        Duration::from_millis(FRAME_DEVTOOLS_MS),
    )
    .await?;
    parse_frame_tree(&value)
}

async fn create_world_for_frame(
    page: &PanelPage,
    frame: &str,
    document: &str,
    cx: &AsyncApp,
) -> Option<i64> {
    let world_name = format!("threadbear-direct:{document}:{frame}");
    let result = devtools_timeout(
        page,
        "Page.createIsolatedWorld",
        json!({
            "frameId": frame, "worldName": world_name, "grantUniveralAccess": false,
        }),
        cx,
        Duration::from_millis(FRAME_DEVTOOLS_MS),
    )
    .await?;
    result["executionContextId"].as_i64()
}

async fn install_frame_script(page: &PanelPage, world: i64, cx: &AsyncApp) -> bool {
    eval_timeout(
        page,
        world,
        SCRIPT,
        cx,
        Duration::from_millis(FRAME_DEVTOOLS_MS),
    )
    .await
    .is_some()
}

async fn observe_child_frames(
    request: &Request,
    page: &PanelPage,
    control: &TabControl,
    cx: &AsyncApp,
    epoch: u64,
    loads: u32,
    address: &str,
) -> Value {
    let Some(before) = read_frame_tree(page, cx).await else {
        return denied("The child frame tree is unavailable.");
    };
    // Leave the rest of the request for the final document check and reply. A
    // frame that stalls cannot hold the whole observation past its budget.
    let budget_end = millis().saturating_add(6_000).min(request.deadline);
    let stable = |tree: &FrameTree| {
        !request.expired()
            && millis() < budget_end
            && !control.closed.get()
            && epoch == control.generation.get()
            && page.loads() == loads
            && page.address() == address
            && frame_signature(tree) == frame_signature(&before)
            && tree.refused == before.refused
    };
    if before.children.is_empty() {
        let Some(after) = read_frame_tree(page, cx).await else {
            return denied("The child frame tree changed before it could be read.");
        };
        if !stable(&after) {
            return denied("The child frame tree changed before it could be read.");
        }
        control.remember_frames(Vec::new());
        return json!({
            "status":"done",
            "frames":[],
            "refused": before.refused.json(),
            "capability":"same-origin-local",
        });
    }
    let mut refusals = before.refused.clone();
    let mut observations = Vec::new();
    for child in &before.children {
        if !stable(&before) {
            return denied("The child frame tree changed before it could be read.");
        }
        let world = if let Some(world) = control.frame_world(&child.id, &child.document) {
            world
        } else {
            let Some(world) = create_world_for_frame(page, &child.id, &child.document, cx).await
            else {
                return denied("An admitted child frame has no execution context.");
            };
            if !install_frame_script(page, world, cx).await {
                return denied("An admitted child frame's execution context closed.");
            }
            control.remember_frame_world(&child.id, &child.document, world);
            world
        };
        let identity = json!({
            "tabId": request.tab,
            "documentId": child.document,
            "frameId": child.id,
            "contextId": world,
            "epoch": epoch,
        });
        // The two origin keys are opaque and equal only after the Rust read
        // proved exact securityOrigin equality. No URL or origin is returned.
        let args = json!({
            "action":"frame_observe",
            "identity":identity.clone(),
            "current":identity,
            "originKey":"admitted",
            "topOriginKey":"admitted",
            "depth":child.depth,
            "treeDepth":2,
        });
        let call = format!("globalThis.threadbearDirect?.({args}) ?? null");
        let Some(result) = eval_timeout(
            page,
            world,
            &call,
            cx,
            Duration::from_millis(FRAME_DEVTOOLS_MS),
        )
        .await
        .filter(|value| value.is_object()) else {
            return denied("An admitted child frame stopped responding.");
        };
        match result["status"].as_str() {
            Some("done") => {
                let raw_text = result["text"].as_str().unwrap_or_default();
                let text: String = raw_text.chars().take(4_000).collect();
                let Some(raw_roles) = result["roles"].as_array() else {
                    return denied("An admitted child frame returned an invalid observation.");
                };
                let bounded_roles: Vec<Value> = raw_roles.iter().take(40).cloned().collect();
                let roles = Value::Array(bounded_roles);
                observations.push(FrameObservation {
                    handle: FrameHandle {
                        tab: request.tab.clone().unwrap_or_default(),
                        frame: child.id.clone(),
                        document: child.document.clone(),
                        parent: child.parent.clone(),
                        depth: child.depth,
                        origin: child.origin.clone(),
                        epoch,
                    },
                    text,
                    roles,
                    truncated: result["truncated"].as_bool().unwrap_or(false)
                        || raw_text.chars().count() > 4_000
                        || raw_roles.len() > 40,
                });
            }
            Some("not_executed") => match result["code"].as_str() {
                Some("invisible") => refusals.invisible += 1,
                Some("closed_shadow") => refusals.closed_shadow += 1,
                _ => return denied("An admitted child frame could not be read safely."),
            },
            _ => return denied("An admitted child frame returned an invalid observation."),
        }
    }
    let Some(after) = read_frame_tree(page, cx).await else {
        return denied("The child frame tree changed while it was being read.");
    };
    if !stable(&after) {
        return denied("The child frame tree changed while it was being read.");
    }
    if !known_document(page, cx).await {
        return denied("The child frame document could not be safely inspected.");
    }
    let tokens = control.remember_frames(
        observations
            .iter()
            .map(|item| item.handle.clone())
            .collect(),
    );
    let frames: Vec<Value> = observations
        .iter()
        .map(|item| {
            let token = tokens
                .iter()
                .find(|(_, handle)| handle.same_identity(&item.handle))
                .map(|(token, _)| token.clone())
                .unwrap_or_default();
            json!({
                "frameRef": token,
                "depth": item.handle.depth,
                "text": item.text,
                "roles": item.roles,
                "truncated": item.truncated,
            })
        })
        .collect();
    json!({
        "status":"done",
        "frames":frames,
        "refused": refusals.json(),
        "capability":"same-origin-local",
    })
}

async fn inspect_child_frame(
    scope: &PageReadScope<'_>,
    cx: &AsyncApp,
    frame_ref: &str,
    options: &Value,
) -> Value {
    let Some(tab) = scope.request.tab.as_deref() else {
        return denied("Specify an embedded tab ID.");
    };
    let Some(handle) = scope.control.frame_handle(frame_ref, tab) else {
        return denied("That child frame reference is stale or belongs to another tab.");
    };
    if handle.epoch != scope.epoch || scope.epoch != scope.control.generation.get() {
        return denied("That child frame reference is stale.");
    }
    if options["operation"].as_str() != Some("tree") || options.get("scopeRef").is_some() {
        return denied("A child frame reference only supports an unscoped semantic tree.");
    }
    let Some(before) = read_frame_tree(scope.page, cx).await else {
        return denied("The child frame tree is unavailable.");
    };
    let Some(node) = before.children.iter().find(|node| node.id == handle.frame) else {
        return denied("That child frame is no longer present.");
    };
    if node.document != handle.document
        || node.parent != handle.parent
        || node.depth != handle.depth
        || node.origin != handle.origin
        || before.root.origin != handle.origin
    {
        return denied("That child frame document changed.");
    }
    let world = if let Some(world) = scope.control.frame_world(&node.id, &node.document) {
        world
    } else {
        let Some(world) = create_world_for_frame(scope.page, &node.id, &node.document, cx).await
        else {
            return denied("The child frame's execution context is unavailable.");
        };
        if !install_frame_script(scope.page, world, cx).await {
            return denied("The child frame's execution context closed.");
        }
        scope
            .control
            .remember_frame_world(&node.id, &node.document, world);
        world
    };
    let mut scoped = options.clone();
    if let Some(object) = scoped.as_object_mut() {
        object.remove("frameRef");
    }
    let args = json!({"action":"inspect_elements","options":scoped,"epoch":scope.epoch});
    let call = format!("globalThis.threadbearDirect?.({args}) ?? null");
    let Some(result) = eval_timeout(
        scope.page,
        world,
        &call,
        cx,
        Duration::from_millis(FRAME_DEVTOOLS_MS),
    )
    .await
    .filter(|value| value.is_object()) else {
        return denied("The child frame stopped responding.");
    };
    let Some(after) = read_frame_tree(scope.page, cx).await else {
        return denied("The child frame tree changed while it was being read.");
    };
    let unchanged = after.children.iter().any(|later| {
        later.id == node.id
            && later.document == node.document
            && later.parent == node.parent
            && later.depth == node.depth
            && later.origin == node.origin
            && after.root.origin == node.origin
    });
    if !unchanged
        || after.refused != before.refused
        || scope.epoch != scope.control.generation.get()
        || scope.page.loads() != scope.loads
        || scope.page.address().as_str() != scope.address
        || scope.request.expired()
        || scope.control.closed.get()
    {
        return denied("The child frame document changed while it was being read.");
    }
    if !known_document(scope.page, cx).await {
        return denied("The child frame document could not be safely inspected.");
    }
    result
}

async fn known_document(page: &PanelPage, cx: &AsyncApp) -> bool {
    known_document_with_root(page, None, cx).await
}

/// The privacy walk is strict except for one browser-owned backend node id
/// that the caller has already proved is the renderer's own closed root.
async fn known_document_with_root(
    page: &PanelPage,
    trusted_root: Option<u64>,
    cx: &AsyncApp,
) -> bool {
    let Some(document) = devtools(
        page,
        "DOM.getDocument",
        json!({"depth":-1,"pierce":true}),
        cx,
    )
    .await
    else {
        return false;
    };
    let Some(root) = document.get("root") else {
        return false;
    };
    let mut stack = vec![root];
    let mut count = 0;
    let mut trusted_seen = trusted_root.is_none();
    while let Some(node) = stack.pop() {
        count += 1;
        if count > 6000 {
            return false;
        }
        if node["shadowRootType"] == "closed" {
            let Some(backend_id) = node["backendNodeId"].as_u64() else {
                return false;
            };
            if Some(backend_id) != trusted_root {
                return false;
            }
            trusted_seen = true;
        }
        for section in ["children", "shadowRoots", "pseudoElements"] {
            if let Some(children) = node[section].as_array() {
                stack.extend(children);
            }
        }
        // DOM.getDocument(pierce:true) hangs a local child frame's document
        // off the iframe node as contentDocument. It is not in "children", so
        // this check must follow it or a closed shadow root inside an admitted
        // child frame would go unnoticed.
        if let Some(child_document) = node.get("contentDocument") {
            stack.push(child_document);
        }
    }
    trusted_seen
}

/// Resolve the exact closed ShadowRoot object the isolated-world renderer
/// created. The expression is fixed and takes no caller input. The returned
/// object handle is described once by DOM.describeNode for the browser-owned
/// backendNodeId, then released. A page-created root cannot produce this
/// handle, and an imitation attribute, id, selector or element name is never
/// consulted.
async fn highlight_root_backend(page: &PanelPage, world: i64, cx: &AsyncApp) -> Option<u64> {
    let evaluated = devtools_timeout(
        page,
        "Runtime.evaluate",
        json!({
            "contextId": world,
            "expression": r#"globalThis.threadbearDirect?.({action:"highlight_root"}) ?? null"#,
            "returnByValue": false,
            "silent": true,
            "userGesture": false,
        }),
        cx,
        Duration::from_secs(1),
    )
    .await?;
    let object_id = evaluated["result"]["objectId"].as_str()?.to_owned();
    let described = devtools_timeout(
        page,
        "DOM.describeNode",
        json!({"objectId": object_id.clone(), "depth": 0, "pierce": false}),
        cx,
        Duration::from_secs(1),
    )
    .await;
    let _ = devtools_timeout(
        page,
        "Runtime.releaseObject",
        json!({"objectId": object_id}),
        cx,
        Duration::from_millis(500),
    )
    .await;
    let node = described?.get("node")?.clone();
    node["backendNodeId"].as_u64()
}

async fn highlight_known_document(scope: &PageReadScope<'_>, cx: &AsyncApp, world: i64) -> bool {
    let current = || {
        !scope.request.expired()
            && !scope.control.closed.get()
            && scope.control.generation.get() == scope.epoch
            && scope.page.loads() == scope.loads
            && scope.page.address().as_str() == scope.address
            && scope.page.input_count() == scope.inputs
    };
    if !current() {
        return false;
    }
    if !scope.control.highlight.get() {
        return known_document_with_root(scope.page, None, cx).await && current();
    }
    let Some(trusted_root) = highlight_root_backend(scope.page, world, cx).await else {
        return false;
    };
    if !current() {
        return false;
    }
    known_document_with_root(scope.page, Some(trusted_root), cx).await && current()
}

async fn create_world(page: &PanelPage, cx: &AsyncApp) -> Option<i64> {
    let tree = devtools(page, "Page.getFrameTree", json!({}), cx).await?;
    let frame = tree["frameTree"]["frame"]["id"].as_str()?;
    let result = devtools(
        page,
        "Page.createIsolatedWorld",
        json!({
            "frameId":frame, "worldName":"threadbear-direct", "grantUniveralAccess":false,
        }),
        cx,
    )
    .await?;
    result["executionContextId"].as_i64()
}

async fn eval(page: &PanelPage, world: i64, expression: &str, cx: &AsyncApp) -> Option<Value> {
    eval_timeout(page, world, expression, cx, Duration::from_secs(4)).await
}

async fn eval_timeout(
    page: &PanelPage,
    world: i64,
    expression: &str,
    cx: &AsyncApp,
    timeout: Duration,
) -> Option<Value> {
    let result = devtools_timeout(
        page,
        "Runtime.evaluate",
        json!({
            "contextId": world, "expression": expression, "returnByValue":true, "silent":true,
            "userGesture":false,
        }),
        cx,
        timeout,
    )
    .await?;
    if result.get("exceptionDetails").is_some() {
        return None;
    }
    // Installation returns undefined, represented here by a null value.
    Some(result["result"]["value"].clone())
}

async fn devtools(page: &PanelPage, method: &str, params: Value, cx: &AsyncApp) -> Option<Value> {
    devtools_timeout(page, method, params, cx, Duration::from_secs(4)).await
}

async fn devtools_timeout(
    page: &PanelPage,
    method: &str,
    params: Value,
    cx: &AsyncApp,
    timeout: Duration,
) -> Option<Value> {
    use futures::{pin_mut, FutureExt};
    let byte_limit = if method == "DOM.getDocument" {
        6 * 1024 * 1024
    } else {
        3 * 1024 * 1024
    };
    let reply = page.devtools_bounded(method, params, byte_limit).fuse();
    let timer = cx.background_executor().timer(timeout).fuse();
    pin_mut!(reply, timer);
    futures::select_biased! { result = reply => result.ok()?.ok(), _ = timer => None }
}

fn denied(reason: &str) -> Value {
    json!({"status":"not_executed","reason":reason})
}

fn web_url(url: &str) -> bool {
    threadbear_web::site(url).is_some()
        && !url
            .split_once("://")
            .map(|(_, rest)| rest.split(['/', '?', '#']).next().unwrap_or_default())
            .is_none_or(|authority| authority.contains('@'))
}

fn limited(text: &str, limit: usize) -> String {
    text.chars()
        .filter(|ch| !ch.is_control())
        .take(limit)
        .collect()
}

/// Committed renderer text is bounded before it reaches the page. The limit is
/// in Unicode scalar values, not UTF-16 units, like the old keyboard planner.
const INSERT_TEXT_MAX_CHARS: usize = 4_000;
/// The existing snapshot reference format and bound.
const INSERT_TEXT_MAX_REF_BYTES: usize = 80;

fn validate_insert_text(reference: &str, text: &str) -> Result<(), String> {
    if reference.is_empty()
        || reference.len() > INSERT_TEXT_MAX_REF_BYTES
        || reference.chars().any(char::is_control)
        || !reference
            .chars()
            .next()
            .is_some_and(|first| first.is_ascii_alphanumeric())
        || !reference
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '_' | '.' | ':' | '-'))
    {
        return Err("the insert-text reference is malformed; take a fresh snapshot".to_owned());
    }
    if text.is_empty() {
        return Err("insert_text needs nonempty committed text".to_owned());
    }
    if text.chars().count() > INSERT_TEXT_MAX_CHARS {
        return Err(format!(
            "insert_text is longer than {INSERT_TEXT_MAX_CHARS} characters"
        ));
    }
    for character in text.chars() {
        if matches!(character, '\r' | '\n') {
            continue;
        }
        if character.is_control() {
            return Err(
                "insert_text contains a control character; tabs and IME composition are separate paths"
                    .to_owned(),
            );
        }
    }
    Ok(())
}

fn display_url(url: &str) -> String {
    if !web_url(url) {
        return String::new();
    }
    limited(url.split(['?', '#']).next().unwrap_or_default(), 400)
}

#[cfg(test)]
mod tests {
    #[cfg(target_os = "macos")]
    use super::Command;
    use super::{validate_insert_text, TabControl, INSERT_TEXT_MAX_CHARS};

    #[cfg(target_os = "macos")]
    #[test]
    fn only_download_start_joins_the_page_mutation_gate() {
        assert!(Command::Download {
            reference: "a-b:1".to_owned()
        }
        .changes_page());
        assert!(!Command::DownloadStatus {
            download: "a".to_owned()
        }
        .changes_page());
        assert!(!Command::DownloadSave {
            download: "a".to_owned(),
            artifact: "browser-dl-0000000000000000".to_owned()
        }
        .changes_page());
        assert!(!Command::DownloadCancel {
            download: "a".to_owned()
        }
        .changes_page());
    }

    #[test]
    fn insert_text_is_bounded_and_keeps_line_breaks() {
        assert!(validate_insert_text("a-b:1", "one\ntwo").is_ok());
        assert!(validate_insert_text("a-b:1", "é😀").is_ok());
        assert!(validate_insert_text("", "x").is_err());
        assert!(validate_insert_text("a b:1", "x").is_err());
        assert!(validate_insert_text("a-b:1", "").is_err());
        assert!(validate_insert_text("a-b:1", "tab\there").is_err());
        assert!(validate_insert_text("a-b:1", "nul\0here").is_err());
        let at_limit = "a".repeat(INSERT_TEXT_MAX_CHARS);
        assert!(validate_insert_text("a-b:1", &at_limit).is_ok());
        let over = "a".repeat(INSERT_TEXT_MAX_CHARS + 1);
        assert!(validate_insert_text("a-b:1", &over).is_err());
    }

    #[test]
    fn opening_the_inspector_invalidates_waiting_once_and_keeps_human() {
        let control = TabControl::default();
        control.waiting.borrow_mut().push_back("queued".to_owned());
        let before = control.generation.get();
        control.set_inspected(true);
        assert!(control.inspected.get());
        assert!(!control.human.get());
        assert!(!control.active());
        control.busy.set(true);
        assert!(control.active());
        control.busy.set(false);
        assert_ne!(control.generation.get(), before);
        assert!(control.waiting.borrow().is_empty());
        let after = control.generation.get();
        control.set_inspected(true);
        assert_eq!(control.generation.get(), after);
        control.human.set(true);
        control.set_inspected(false);
        assert!(!control.inspected.get());
        assert!(control.human.get());
    }

    #[test]
    fn closing_the_inspector_does_not_change_human_or_a_mutation() {
        let control = TabControl::default();
        control.human.set(true);
        control.mutation.set(true);
        control.set_inspected(true);
        control.set_inspected(false);
        assert!(!control.inspected.get());
        assert!(control.human.get());
        assert!(control.mutating());
    }
}

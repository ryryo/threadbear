// The local app side of the typed embedded Browser transport.
mod capture;
#[cfg(target_os = "macos")]
mod environment;
#[cfg(target_os = "macos")]
mod full_capture;
#[cfg(target_os = "macos")]
mod full_page;
#[cfg(target_os = "macos")]
mod native_full_capture;
#[cfg(target_os = "macos")]
mod native_keyboard;
#[cfg(target_os = "macos")]
mod native_pointer;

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
const IMAGE_LIMIT: usize = 2 * 1024 * 1024;
const OPEN_MAX_MS: u64 = 70_000;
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
}

pub(crate) fn disconnect() {
    PENDING.with(|requests| {
        for request in requests.borrow().values() {
            request.cancelled.set(true);
        }
    });
}

#[derive(Default)]
pub(crate) struct TabControl {
    pub(crate) closed: Cell<bool>,
    pub(crate) human: Cell<bool>,
    pub(crate) annotating: Cell<bool>,
    pub(crate) generation: Cell<u64>,
    busy: Cell<bool>,
    mutation: Cell<bool>,
    waiting: RefCell<VecDeque<String>>,
    uncertain: Cell<Option<u32>>,
    world: Cell<Option<(u32, i64)>>,
}

impl TabControl {
    pub(crate) fn set_human(&self, value: bool) {
        self.human.set(value);
        self.invalidate();
    }

    pub(crate) fn mutating(&self) -> bool {
        self.mutation.get() || self.uncertain.get().is_some()
    }

    pub(crate) fn observed_load(&self, loads: u32) {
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
    }
}

#[derive(Clone, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
enum Command {
    List,
    Open {
        url: String,
        #[serde(default)]
        isolated: bool,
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
    NativeKeyboard {
        #[serde(flatten)]
        keyboard: native_keyboard::Spec,
    },
    #[cfg(target_os = "macos")]
    NativePointer {
        #[serde(flatten)]
        pointer: native_pointer::Spec,
    },
    Handoff,
}

impl Command {
    fn diagnostic_kind(&self) -> Option<&'static str> {
        match self {
            Self::Click { .. } | Self::SetChecked { .. } => Some("click"),
            Self::Fill { .. } | Self::Clear { .. } => Some("type"),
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
            Self::Environment { .. } | Self::NativeKeyboard { .. } | Self::NativePointer { .. }
        ) {
            return true;
        }
        matches!(
            self,
            Self::Navigate { .. }
                | Self::History { .. }
                | Self::Click { .. }
                | Self::Fill { .. }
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
    fn expired(&self) -> bool {
        self.cancelled.get()
            || millis() >= self.deadline
            || self
                .client
                .as_ref()
                .and_then(|client| client.connected_session())
                != Some(self.session)
    }

    fn first_delivery(&self) -> bool {
        let now = millis();
        let budget = if matches!(
            self.command,
            Command::Open { .. } | Command::CaptureFullPage
        ) {
            OPEN_MAX_MS
        } else {
            15_000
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

async fn execute(request: &Request, window: AnyWindowHandle, cx: &mut AsyncApp) -> Value {
    if request.expired() {
        return denied("The command expired before it reached the app.");
    }
    match &request.command {
        Command::List => {
            return cx.update(|cx| {
                let tabs: Vec<_> = web_panels::browser_tabs(&request.thread, cx)
                    .iter().map(|tab| {
                        let page = web_panels::browser_tab_page(&request.thread, &tab.id, cx);
                        json!({
                            "id": tab.id, "url": display_url(page.as_ref().map(|p| p.address()).filter(|a| !a.is_empty()).as_deref().unwrap_or(&tab.url)),
                            "title": page.map(|p| limited(&p.title(), 180)),
                            "human": tab.control.human.get(),
                        })
                    }).collect();
                let visible = web_panels::browser_selected(&request.thread, cx)
                    .filter(|id| web_panels::browser_tab_page(&request.thread, id, cx).is_some_and(|page| !page.hidden()));
                json!({"status":"done", "visibleTab": visible, "tabs": tabs})
            });
        }
        Command::Open { url, isolated } => {
            return open_browser(request, url, *isolated, window, cx).await;
        }
        _ => {}
    }

    let Some(tab_id) = request.tab.as_deref() else {
        return denied("Specify an embedded tab ID.");
    };
    let Some((tab, page)) = cx.update(|cx| {
        Some((
            web_panels::browser_tab(&request.thread, tab_id, cx)?,
            web_panels::browser_tab_page(&request.thread, tab_id, cx)?,
        ))
    }) else {
        return denied("That embedded tab is unavailable.");
    };

    let control = &tab.control;
    control.observed_load(page.loads());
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
        return wait_for_page(request, control, &page, *timeout_ms, cx).await;
    }
    if matches!(request.command, Command::Handoff) {
        control.set_human(true);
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
    #[cfg(target_os = "macos")]
    if let Command::NativePointer { pointer } = &request.command {
        return native_pointer::dispatch(request, &page, control, pointer, cx).await;
    }
    #[cfg(target_os = "macos")]
    if let Command::NativeKeyboard { keyboard } = &request.command {
        return native_keyboard::dispatch(request, &page, control, keyboard, cx).await;
    }
    #[cfg(target_os = "macos")]
    if let Command::Environment { setting } = &request.command {
        return set_environment(request, &page, setting.clone(), cx).await;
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
    setting: environment::Request,
    cx: &AsyncApp,
) -> Value {
    use futures::{pin_mut, FutureExt};

    if request.expired()
        || page.loading()
        || !web_url(&page.address())
        || page.environment().capture_count() != 0
    {
        return denied("The tab is not ready for an environment change.");
    }
    let change = environment::execute(page, page.environment(), setting).fuse();
    let timeout = cx
        .background_executor()
        .timer(Duration::from_secs(5))
        .fuse();
    pin_mut!(change, timeout);
    match futures::select_biased! { result = change => Some(result), _ = timeout => None } {
        Some(Ok(
            response @ (environment::Response::Applied { .. }
            | environment::Response::Unchanged { .. }),
        )) => response.json(),
        Some(Ok(environment::Response::Deferred { .. })) => {
            denied("The tab is capturing an image.")
        }
        Some(Err(environment::Failure::NotExecuted(reason))) => denied(&limited(&reason, 400)),
        _ => {
            json!({"status":"outcome_unknown","reason":"The environment did not confirm its full change."})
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
    cx: &AsyncApp,
) -> Value {
    use futures::{pin_mut, FutureExt};

    let end = millis()
        .saturating_add(timeout_ms.unwrap_or(5_000).clamp(100, 9_000))
        .min(request.deadline.saturating_sub(REPLY_MARGIN_MS));
    loop {
        if request.expired() || control.closed.get() {
            return denied("The tab or Browser connection went away while waiting.");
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
    window: AnyWindowHandle,
    cx: &mut AsyncApp,
) -> Value {
    if !web_url(url) {
        return denied("Use an HTTP or HTTPS URL without credentials.");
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

fn blocked(control: &TabControl, page: &PanelPage) -> bool {
    control.human.get() || control.annotating.get() || page.has_keyboard()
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
    let current = || {
        !request.expired()
            && !control.closed.get()
            && page.loads() == loads
            && page.address() == address
    };
    let safe_to_dispatch = || {
        current()
            && (!request.command.changes_page()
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

    let reads_document = matches!(
        request.command,
        Command::Snapshot
            | Command::Observe
            | Command::InspectElements { .. }
            | Command::Wait {
                condition: WaitCondition::Text | WaitCondition::Element,
                ..
            }
    );
    let takes_picture = matches!(
        request.command,
        Command::Screenshot | Command::Capture { .. } | Command::CaptureFullPage
    );
    let checks_dom = reads_document || takes_picture;
    if checks_dom && !known_document(page, cx).await {
        return denied(
            "The page has a closed component or its document could not be safely inspected.",
        );
    }
    if !safe_to_dispatch() {
        return denied("The tab changed before dispatch.");
    }
    let args = match &request.command {
        Command::Snapshot => json!({"action":"snapshot","id":request.id,"epoch":epoch}),
        Command::Observe => json!({"action":"observe","id":request.id,"epoch":epoch}),
        Command::InspectElements { options } => {
            json!({"action":"inspect_elements","options":options,"epoch":epoch})
        }
        Command::Wait {
            condition, query, ..
        } => {
            json!({"action":"probe_wait","id":request.id,"epoch":epoch,
                "condition":condition,"query":query,"url":display_url(&address)})
        }
        Command::Click { reference } => json!({"action":"click","ref":reference,"epoch":epoch}),
        Command::Fill { reference, text } => {
            json!({"action":"fill","ref":reference,"text":text,"epoch":epoch})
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
        _ => return denied("Unsupported command."),
    };
    if request.command.changes_page() {
        page.begin_direct_action();
    }
    let mut args = args;
    if request.command.changes_page() {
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
    if reads_document && !known_document(page, cx).await {
        return denied("The page changed or could not be safely inspected.");
    }
    if !current() && !request.command.changes_page() {
        return denied("The page changed while it was being read.");
    }
    if takes_picture && result["status"] == "done" {
        #[cfg(target_os = "macos")]
        if matches!(request.command, Command::CaptureFullPage) {
            let capture = full_page::CapturePage {
                request,
                page,
                control,
                world,
                epoch,
                inputs,
                loads,
                address: &address,
            };
            return capture.run(result, cx).await;
        }
        let Some((format, params)) = capture_parameters(&request.command, &result) else {
            return denied("The requested image region is outside the viewport.");
        };
        #[cfg(target_os = "macos")]
        let Ok(lease) =
            environment::CaptureLease::begin_at(page.environment(), page.environment_layout())
        else {
            return denied("The page's viewport is changing.");
        };
        let photo = devtools(page, "Page.captureScreenshot", params, cx).await;
        if !known_document(page, cx).await {
            return denied("The page changed or could not be safely inspected.");
        }
        let check = eval(
            page,
            world,
            r#"globalThis.threadbearDirect?.({action:"screenshot"}) ?? null"#,
            cx,
        )
        .await;
        if !current()
            || epoch != control.generation.get()
            || inputs != page.input_count()
            || check.as_ref() != Some(&result)
        {
            return denied("The page changed during capture.");
        }
        #[cfg(target_os = "macos")]
        if !lease
            .finish_at(page.environment_layout())
            .is_ok_and(|capture| capture.valid)
        {
            return denied("The Browser pane changed during capture.");
        }
        return captured_image(&request.command, format, photo)
            .unwrap_or_else(|| denied("The image was unavailable or too large."));
    }
    result
}

async fn known_document(page: &PanelPage, cx: &AsyncApp) -> bool {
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
    while let Some(node) = stack.pop() {
        count += 1;
        if count > 6000 || node["shadowRootType"] == "closed" {
            return false;
        }
        for section in ["children", "shadowRoots", "pseudoElements"] {
            if let Some(children) = node[section].as_array() {
                stack.extend(children);
            }
        }
    }
    true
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
    let result = devtools(
        page,
        "Runtime.evaluate",
        json!({
            "contextId": world, "expression": expression, "returnByValue":true, "silent":true,
            "userGesture":false,
        }),
        cx,
    )
    .await?;
    if result.get("exceptionDetails").is_some() {
        return None;
    }
    // Installation returns undefined, represented here by a null value.
    Some(result["result"]["value"].clone())
}

async fn devtools(page: &PanelPage, method: &str, params: Value, cx: &AsyncApp) -> Option<Value> {
    use futures::{pin_mut, FutureExt};
    let byte_limit = if method == "DOM.getDocument" {
        6 * 1024 * 1024
    } else {
        3 * 1024 * 1024
    };
    let reply = page.devtools_bounded(method, params, byte_limit).fuse();
    let timer = cx
        .background_executor()
        .timer(Duration::from_secs(4))
        .fuse();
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

fn display_url(url: &str) -> String {
    if !web_url(url) {
        return String::new();
    }
    limited(url.split(['?', '#']).next().unwrap_or_default(), 400)
}

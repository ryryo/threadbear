// Web panels beside a thread (panel.web, panel.bar, panel.convex): a patch's
// url panel and the Convex panel, ports of the Swift app's WebPanel,
// WebPanelPool, DockPaneButtons, ConvexPanel and ConvexWebPage
// (PanelsView.swift), drawn through the web runtime (web_runtime.rs).
//
// A page is a native view (threadbear_web::PanelPage) over its panel's
// layout slot, kept loaded between visits, four at a time as the Swift pool
// keeps them, the one used longest ago closing first. GPUI can't draw over a
// native view, so a page is shown and placed by the main window once a frame,
// after everything's laid out (`sweep`): where its panel was drawn that
// frame, hidden everywhere else, and hidden while a dialog, a sheet or one of
// the app's menus could be over it. For the same reason the Convex panel's
// deployment menu is a native one, as the Swift app's is anyway.
//
// Until the runtime's installed (or where there's none yet), a panel asks for
// it as diagrams do, says why when it can't, and offers Open in browser, so
// the app works without it.
use crate::app::Threadbear;
use crate::highlights::{icon, palette, tipped, tipped_as, Palette};
use crate::push_button::PushButton;
use crate::spinner::Spinner;
use crate::style::{self, px};
use crate::web_runtime::{self, Engine};
use futures::StreamExt as _;
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _, Sizable as _, WindowExt as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};
use std::ffi::c_void;
#[cfg(target_os = "macos")]
use std::path::PathBuf;
use std::rc::Rc;
use std::sync::Arc;
use std::time::Duration;
use threadbear_client::runner::Client;
use threadbear_core::browser_data::ProfileId;
#[cfg(target_os = "macos")]
use threadbear_core::browser_data::{
    DataRefusal, Origin, OwnerId, SiteDataClearWitness, SiteDataType, TabId,
};
use threadbear_core::convex_panel::{self as convex, Choice, Deployment, Key, Login};
use threadbear_core::highlights::Panel;
use threadbear_core::inbox::ThreadSummary;
use threadbear_core::tr;
use threadbear_core::web_runtime::State;
#[cfg(target_os = "macos")]
use threadbear_web::PreparedPage;
use threadbear_web::{PanelEvent, PanelKind, PanelPage};

#[cfg(target_os = "macos")]
pub(crate) mod browser_auth;
#[cfg(target_os = "macos")]
pub(crate) mod browser_file;
#[cfg(target_os = "macos")]
pub(crate) mod browser_file_host;
#[cfg(target_os = "macos")]
pub(crate) mod browser_permission;
#[cfg(target_os = "macos")]
pub(crate) mod browser_permission_os;
#[cfg(all(feature = "automation", target_os = "macos"))]
mod file_probe;
#[cfg(target_os = "macos")]
use self::browser_file::BrowserFileHostSlot;

pub(crate) mod browser_inspector;
pub(crate) mod named_profiles;
#[cfg(target_os = "macos")]
mod profile_clone;
#[cfg(target_os = "macos")]
pub(crate) mod site_data;
#[cfg(target_os = "macos")]
pub(crate) use profile_clone::SourceWitness as BrowserCloneWitness;
pub(crate) mod tab_lifetime;

/// Pages kept loaded at once (WebPanelPool.capacity).
const CAPACITY: usize = 4;
const BROWSER_CAPACITY: usize = 12;
/// A bound on a named context that never reports initialized, so a pending
/// page cannot hold its lease forever. It is a failure deadline, not a wait.
#[cfg(target_os = "macos")]
const NAMED_CONTEXT_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Clone)]
pub(crate) struct BrowserTab {
    pub(crate) id: String,
    pub(crate) url: String,
    pub(crate) control: Rc<crate::browser_direct::TabControl>,
    pub(crate) isolated: bool,
    /// Whether this ordinary tab came from an agent Browser open. Only that
    /// provenance uses the process-local agent context; a person-created
    /// ordinary tab is the private persistent default on macOS.
    pub(crate) agent_ephemeral: bool,
    /// The named profile this tab opened with. A tab never changes it.
    #[cfg(target_os = "macos")]
    pub(crate) profile: Option<ProfileId>,
    #[cfg(target_os = "macos")]
    pub(crate) binding: Option<named_profiles::NamedBinding>,
    /// The stable CEF-side file host for this tab. Its inner host is replaced
    /// for each exact request, so it is not a tab-wide permission.
    #[cfg(target_os = "macos")]
    pub(crate) file_host: Arc<BrowserFileHostSlot>,
}

impl BrowserTab {
    /// The person-created ordinary profile is private from Browser agent
    /// commands. This is provenance and profile shape only: never focus,
    /// selection, visibility or the current control handoff.
    pub(crate) fn agent_private(&self) -> bool {
        #[cfg(target_os = "macos")]
        {
            !self.isolated && self.profile.is_none() && !self.agent_ephemeral
        }
        #[cfg(not(target_os = "macos"))]
        {
            false
        }
    }

    pub(crate) fn profile_id(&self) -> Option<&ProfileId> {
        #[cfg(target_os = "macos")]
        {
            self.profile.as_ref()
        }
        #[cfg(not(target_os = "macos"))]
        {
            None
        }
    }
}

/// A named page waiting for CEF to initialize its context. It keeps the
/// prepared page, and so exactly one lease and context, until it is finished,
/// abandoned or its deadline passes.
#[cfg(target_os = "macos")]
struct PendingNamedPage {
    prepared: PreparedPage,
    window: gpui_kit::AnyWindowHandle,
    url: String,
    thread: String,
    tab: String,
    generation: u64,
}

#[cfg(target_os = "macos")]
enum NamedReady {
    Ready,
    Failed,
    TimedOut,
}

#[cfg(target_os = "macos")]
impl NamedReady {
    fn message(&self) -> String {
        match self {
            Self::Ready => "Chromium started the named Browser profile.".into(),
            Self::Failed => "Chromium couldn't finish starting the named Browser profile.".into(),
            Self::TimedOut => {
                "Chromium didn't finish starting the named Browser profile in time.".into()
            }
        }
    }
}

#[cfg(target_os = "macos")]
pub(crate) type NamedReadyFuture = std::pin::Pin<
    Box<dyn std::future::Future<Output = Result<(), threadbear_web::ProfileHostError>> + 'static>,
>;

/// A named Browser open that has allocated its tab and reserved its lease,
/// but has not made a page yet. The caller waits for `ready` and then either
/// finishes or abandons it.
#[cfg(target_os = "macos")]
pub(crate) struct PendingNamedBrowser {
    key: String,
    thread: String,
    tab: BrowserTab,
    control_generation: u64,
    ready: Option<NamedReadyFuture>,
}

#[cfg(target_os = "macos")]
impl PendingNamedBrowser {
    fn changed(&self) -> bool {
        self.tab.control.generation.get() != self.control_generation
    }

    pub(crate) fn take_ready(&mut self) -> Option<NamedReadyFuture> {
        self.ready.take()
    }
}

#[cfg(target_os = "macos")]
async fn wait_named_ready(
    ready: impl std::future::Future<Output = Result<(), threadbear_web::ProfileHostError>>,
    timeout: Duration,
    cx: &gpui_kit::AsyncApp,
) -> NamedReady {
    let ready = Box::pin(ready);
    futures::pin_mut!(ready);
    let timer = cx.background_executor().timer(timeout);
    futures::pin_mut!(timer);
    match futures::future::select(ready, timer).await {
        futures::future::Either::Left((Ok(()), _)) => NamedReady::Ready,
        futures::future::Either::Left((Err(_), _)) => NamedReady::Failed,
        futures::future::Either::Right((_, _)) => NamedReady::TimedOut,
    }
}

#[cfg(target_os = "macos")]
fn named_stage_error() -> String {
    "A named Browser context could not be created.".to_owned()
}

#[cfg(target_os = "macos")]
fn named_host_error(error: threadbear_web::ProfileHostError) -> String {
    use threadbear_web::ProfileHostError;
    match error {
        ProfileHostError::ContextCreationFailed => {
            "Chromium couldn't create the named Browser profile.".to_owned()
        }
        ProfileHostError::ContextNotReady => {
            "Chromium is still starting the named Browser profile.".to_owned()
        }
        ProfileHostError::Page(_) => {
            "Chromium couldn't create a page in the named Browser profile.".to_owned()
        }
        ProfileHostError::RuntimeNotReady => "The web runtime is unavailable.".to_owned(),
        ProfileHostError::LeaseStale | ProfileHostError::TabInUse => {
            "The Browser tab's profile binding changed before it started.".to_owned()
        }
        _ => named_stage_error(),
    }
}

#[cfg(target_os = "macos")]
fn named_profile_error(error: named_profiles::NamedProfileError) -> String {
    match error {
        named_profiles::NamedProfileError::Host(host) => named_host_error(host),
        _ => named_stage_error(),
    }
}

#[derive(Default)]
struct BrowserTabs {
    tabs: HashMap<String, Vec<BrowserTab>>,
    selected: HashMap<String, String>,
    next: u64,
    generation: Option<u128>,
}

impl BrowserTabs {
    fn add(&mut self, thread: &str, url: &str) -> Option<BrowserTab> {
        if self.at_capacity() {
            return None;
        }
        self.next = self.next.checked_add(1)?;
        let generation = self.generation.get_or_insert_with(|| {
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        });
        let id = format!("tab-{generation:x}-{}", self.next);
        let tab = BrowserTab {
            #[cfg(target_os = "macos")]
            file_host: BrowserFileHostSlot::new(thread, &id),
            id,
            url: url.to_owned(),
            control: Rc::default(),
            isolated: false,
            agent_ephemeral: false,
            #[cfg(target_os = "macos")]
            profile: None,
            #[cfg(target_os = "macos")]
            binding: None,
        };
        self.tabs
            .entry(thread.to_owned())
            .or_default()
            .push(tab.clone());
        Some(tab)
    }

    fn at_capacity(&self) -> bool {
        self.tabs.values().map(Vec::len).sum::<usize>() >= BROWSER_CAPACITY
    }

    fn get(&self, thread: &str, id: &str) -> Option<&BrowserTab> {
        self.tabs.get(thread)?.iter().find(|tab| tab.id == id)
    }

    #[cfg(target_os = "macos")]
    fn add_named(
        &mut self,
        thread: &str,
        url: &str,
        binding: named_profiles::NamedBinding,
    ) -> Option<BrowserTab> {
        let mut tab = self.add(thread, url)?;
        let stored = self
            .tabs
            .get_mut(thread)?
            .iter_mut()
            .find(|candidate| candidate.id == tab.id)?;
        stored.profile = Some(binding.profile().clone());
        stored.binding = Some(binding.clone());
        tab.profile = stored.profile.clone();
        tab.binding = Some(binding);
        Some(tab)
    }
}

thread_local! {
    /// The main window's frames, counted as it starts each: a page placed in
    /// this frame is shown, one that wasn't is hidden (`sweep`).
    static FRAME: Cell<u64> = const { Cell::new(0) };
}

pub(crate) fn frame_now() -> u64 {
    FRAME.with(Cell::get)
}

/// A page in the pool.
struct Kept {
    /// A patch's url, or "convex:<deployment>".
    key: String,
    page: Rc<PanelPage>,
    /// The frame it was last placed in, and where.
    drawn: Rc<Cell<(u64, Bounds<Pixels>)>>,
    _events: Task<()>,
    focus_events: u64,
}

/// What a Convex panel holds (ConvexPanel's state), by "<thread>/<panel>".
#[derive(Default)]
struct ConvexState {
    thread: String,
    panel: String,
    configured: Deployment,
    choices: Vec<Choice>,
    note: Option<String>,
    loading_choices: bool,
    /// The key for the deployment shown, once the runner's made it.
    key: Option<Key>,
    /// The deployment a key is being asked for.
    fetching: Option<String>,
    /// Why there's no key: the runner's words and its error code.
    failure: Option<(String, i64)>,
    sign_in: Option<Login>,
    sign_in_failure: Option<String>,
    sign_in_task: Option<Task<()>>,
    /// The deployment menu's up (native, and modal while it is).
    menu_open: bool,
}

pub(crate) struct WebPanels {
    pages: Vec<Kept>,
    /// Why a page couldn't be made, by its key.
    failed: HashMap<String, String>,
    browser_urls: HashMap<String, String>,
    browser_tabs: BrowserTabs,
    #[cfg(target_os = "macos")]
    named_profiles: named_profiles::NamedProfiles,
    /// Named pages whose context CEF is still initializing, by their page key.
    #[cfg(target_os = "macos")]
    pending_named: HashMap<String, PendingNamedPage>,
    /// File offers whose native picker is already open for this exact
    /// identity. A second click must not open a duplicate dialog.
    #[cfg(target_os = "macos")]
    file_choosing: std::cell::RefCell<HashSet<threadbear_web::ChooserId>>,
    /// The one site-data confirmation or command in flight for a tab. A
    /// second click or confirm is refused rather than opening another dialog
    /// or sending another clear.
    #[cfg(target_os = "macos")]
    site_data: site_data::Gate,
    /// SEC-02's two fields for the selected Browser sign-in, by page key.
    /// They are dropped with the page and never written anywhere.
    #[cfg(target_os = "macos")]
    auth_forms: HashMap<String, browser_auth::Form>,
    /// Pages asked for this frame, made just after it.
    making: HashSet<String>,
    convex: HashMap<String, ConvexState>,
    /// The deployment each Convex panel shows, by the one it's configured
    /// with, so threads in the same project share it (the Swift app's
    /// `convexPanelDeployments`).
    selections: HashMap<String, String>,
    /// Deployments whose New deploy key was pressed, until it's asked for.
    renewing: HashSet<String>,
    client: Option<Arc<Client>>,
    /// Links that left a panel for the browser, newest last (the dump's).
    left: Vec<String>,
    /// A page of its own site a panel goes to once its page is made, by the
    /// panel's key (`visit`).
    visits: HashMap<String, String>,
    /// Whether something could be over the pages in the last frame.
    covered: bool,
    /// The one human inspector and the exact page that owns it. Opening
    /// replaces any previous owner; an offscreen page takes only its own.
    inspector: RefCell<browser_inspector::Lifecycle>,
}

struct Shared(Entity<WebPanels>);
impl Global for Shared {}

pub(crate) fn init(cx: &mut App) {
    let selections = load_selections();
    let entity = cx.new(|_| WebPanels {
        pages: Vec::new(),
        failed: HashMap::new(),
        browser_urls: HashMap::new(),
        browser_tabs: BrowserTabs::default(),
        #[cfg(target_os = "macos")]
        named_profiles: named_profiles::NamedProfiles::new(),
        #[cfg(target_os = "macos")]
        pending_named: HashMap::new(),
        #[cfg(target_os = "macos")]
        file_choosing: std::cell::RefCell::new(HashSet::new()),
        #[cfg(target_os = "macos")]
        site_data: site_data::Gate::default(),
        #[cfg(target_os = "macos")]
        auth_forms: HashMap::new(),
        making: HashSet::new(),
        convex: HashMap::new(),
        selections,
        renewing: HashSet::new(),
        client: None,
        left: Vec::new(),
        visits: HashMap::new(),
        covered: false,
        inspector: RefCell::new(browser_inspector::Lifecycle::default()),
    });
    cx.set_global(Shared(entity.clone()));
    // The app draws the panels, so it's told when a page, a Convex panel or
    // the runtime changes.
    // ⌘C and the like while a page has the keyboard are the page's.
    cx.intercept_keystrokes(|event, window, cx| {
        // Native focus can change before a frame rebuilds GPUI's key tree.
        crate::review_window::guard_page_shortcut(&event.keystroke, window, cx);
        if edit_key(&event.keystroke, window.window_handle(), cx)
            || browser_navigation_key(&event.keystroke, window, cx)
        {
            cx.stop_propagation();
        }
    })
    .detach();
    cx.observe_new(
        move |app: &mut Threadbear, _: Option<&mut Window>, cx: &mut Context<Threadbear>| {
            let client = app.client.clone();
            entity.update(cx, |p, _| p.client = Some(client));
            cx.observe(&entity, |_, _, cx| cx.notify()).detach();
            if let Some(runtime) = web_runtime::runtime(cx) {
                cx.observe(&runtime, |_, _, cx| cx.notify()).detach();
            }
        },
    )
    .detach();
}

#[cfg(target_os = "macos")]
pub(crate) fn close_at_quit(cx: &mut App) {
    if let Some(panels) = panels(cx) {
        panels.update(cx, |panels, _| {
            panels.pages.clear();
            #[cfg(target_os = "macos")]
            panels.pending_named.clear();
            #[cfg(target_os = "macos")]
            panels.auth_forms.clear();
            panels.named_profiles.release_all();
        });
    }
}

fn panels(cx: &App) -> Option<Entity<WebPanels>> {
    cx.try_global::<Shared>().map(|s| s.0.clone())
}

thread_local! {
    /// Each page's count of clicks and keys when last asked, and when it
    /// last changed, by its key (`holds_a_restart`).
    static USED: std::cell::RefCell<HashMap<String, (u64, Option<std::time::Instant>)>> = std::cell::RefCell::new(HashMap::new());
}

/// Whether a web panel's page holds an update's restart off: what's typed
/// in a page can't be read from here, so one with the keyboard, or clicked
/// or typed in within the last minute, counts as being typed in (core's
/// `web_page_holds`). Asked once a second (app_update.rs).
pub(crate) fn holds_a_restart(cx: &App) -> bool {
    let Some(panels) = panels(cx) else {
        return false;
    };
    let now = std::time::Instant::now();
    USED.with(|used| {
        let mut used = used.borrow_mut();
        let pages = &panels.read(cx).pages;
        used.retain(|key, _| pages.iter().any(|k| &k.key == key));
        let mut holds = false;
        for kept in pages {
            let count = kept.page.input_count();
            // A page first seen here hasn't been used since: only a change
            // in its count from here on counts.
            let seen = used.entry(kept.key.clone()).or_insert((count, None));
            if seen.0 != count {
                *seen = (count, Some(now));
            }
            let ago = seen.1.map(|at| now.duration_since(at).as_secs_f64());
            holds |= threadbear_core::app_update::web_page_holds(kept.page.has_keyboard(), ago);
        }
        holds
    })
}

/// A native Browser page keeps the keyboard even when GPUI's focused
/// element belongs to the conversation. Route its navigation shortcuts
/// through the Browser only while that exact selected page has focus.
fn browser_navigation_key(keystroke: &Keystroke, window: &mut Window, cx: &mut App) -> bool {
    let m = keystroke.modifiers;
    let primary = if cfg!(target_os = "macos") {
        m.platform && !m.control
    } else {
        m.control && !m.platform
    };
    let key = keystroke.key.as_str();
    if !primary
        || m.function
        || !matches!(
            (key, m.alt, m.shift),
            ("l" | "r" | "[" | "]", false, _) | ("i", true, false)
        )
    {
        return false;
    }
    let Some(Some(root)) = window.root::<gpui_kit::base::Root>() else {
        return false;
    };
    let Ok(app) = root.read(cx).view().clone().downcast::<Threadbear>() else {
        return false;
    };
    let side = app.read(cx).side.clone();
    let Some(thread) = side.read(cx).thread(cx) else {
        return false;
    };
    let Some(page) = browser_page(&thread.id, cx) else {
        return false;
    };
    if page.hidden() || !page.has_keyboard() {
        return false;
    }
    side.update(cx, |side, cx| side.browser_key(keystroke, window, cx))
}

/// ⌘C, ⌘X, ⌘V, ⌘A, ⌘Z and ⇧⌘Z while a page has the keyboard: that page's
/// own Edit command, as the Swift app's Edit menu sends copy: to its web
/// view. GPUI's view sees key equivalents before the page does (it answers
/// performKeyEquivalent for the whole window), so without this they'd go to
/// whatever GPUI has focused, the composer say. True when the page took it.
fn edit_key(keystroke: &Keystroke, handle: AnyWindowHandle, cx: &App) -> bool {
    let m = &keystroke.modifiers;
    if !m.platform || m.control || m.alt || m.function {
        return false;
    }
    let command = match (keystroke.key.as_str(), m.shift) {
        ("c", false) => "copy",
        ("x", false) => "cut",
        ("v", false) => "paste",
        ("a", false) => "selectAll",
        ("z", false) => "undo",
        ("z", true) => "redo",
        _ => return false,
    };
    if let Some(handled) = crate::review_window::edit_page_command(handle, command, cx) {
        if handled {
            record_edit(command);
        }
        return handled;
    }
    let Some(panels) = panels(cx) else {
        return false;
    };
    let p = panels.read(cx);
    let Some(kept) = p
        .pages
        .iter()
        .find(|k| !k.page.hidden() && k.page.has_keyboard())
    else {
        return false;
    };
    kept.page.edit(command);
    record_edit(command);
    true
}

fn record_edit(command: &str) {
    EDITS.with(|e| {
        let mut e = e.borrow_mut();
        e.push(command.to_owned());
        let extra = e.len().saturating_sub(10);
        e.drain(..extra);
    });
}

thread_local! {
    /// The Edit commands a page took from the keyboard lately, for the dump.
    static EDITS: std::cell::RefCell<Vec<String>> = const { std::cell::RefCell::new(Vec::new()) };
}

// ---------------------------------------------------------------- the frame

thread_local! {
    /// The Browser's own comment, drawn over its page in this frame.
    static NOTE_COVER: Cell<Option<(u64, *const PanelPage, Bounds<Pixels>)>> = const { Cell::new(None) };
}

pub(crate) fn place_browser_comment(
    page: &Rc<PanelPage>,
    bounds: Bounds<Pixels>,
    window: &mut Window,
) {
    let page = Rc::as_ptr(page);
    let place = move || NOTE_COVER.with(|cover| cover.set(Some((frame_now(), page, bounds))));
    place();
    window.on_prepaint_replay(place);
}

fn browser_comment_cover(page: &PanelPage, frame: u64) -> Option<Bounds<Pixels>> {
    NOTE_COVER
        .with(Cell::get)
        .filter(|(at, owner, _)| *at == frame && std::ptr::eq(*owner, page))
        .map(|(_, _, bounds)| bounds)
}

/// Made as the main window's frame starts (Threadbear's render) and drawn
/// after everything else in it: counts the frame, then once the panels are
/// laid out shows the pages placed in it, where they were placed. `menu_at`
/// is where one of the app's menus is open, if one is; `popover` is the share
/// popover being up.
pub(crate) fn sweeper(menu_at: Option<Point<Pixels>>, popover: bool) -> AnyElement {
    let frame = FRAME.with(|f| {
        f.set(f.get() + 1);
        f.get()
    });
    canvas(
        move |_, window, cx| sweep(frame, menu_at, popover, window, cx),
        |_, _, window, _| {
            // A press anywhere GPUI draws is one outside every page (a page's
            // own view takes the presses over it), so the keyboard comes back
            // from a page that had it, as a click in another view takes it in
            // any Mac app. GPUI's view never asks for it on a click itself.
            window.on_mouse_event(|_: &MouseDownEvent, phase, window, _| {
                if phase.capture()
                    // SAFETY: null or the content view of `window`, open while
                    // its event is handled, on the main thread.
                    && unsafe {
                        threadbear_web::keyboard_holder(
                            native_view(window).unwrap_or(std::ptr::null_mut()),
                        )
                    } == threadbear_web::KeyboardHolder::Page
                {
                    keyboard_to_app(window);
                }
            });
        },
    )
    .absolute()
    .size_0()
    .into_any_element()
}

/// The comparison window has no panel pool, but needs the same native
/// keyboard sweep and capture-phase click reclaim as the main window.
pub(crate) fn keyboard_guard() -> AnyElement {
    canvas(
        |_, window, _| {
            // SAFETY: this open window's view is borrowed on the main thread.
            let holder = unsafe {
                threadbear_web::keyboard_holder(native_view(window).unwrap_or(std::ptr::null_mut()))
            };
            if reclaim_keyboard(holder) {
                keyboard_to_app(window);
            }
        },
        |_, _, window, _| {
            window.on_mouse_event(|_: &MouseDownEvent, phase, window, _| {
                if phase.capture() {
                    keyboard_to_app(window);
                }
            });
        },
    )
    .absolute()
    .size_0()
    .into_any_element()
}

fn reclaim_keyboard(holder: threadbear_web::KeyboardHolder) -> bool {
    use threadbear_web::KeyboardHolder;
    matches!(
        holder,
        KeyboardHolder::HiddenPage | KeyboardHolder::Window | KeyboardHolder::Other
    )
}

/// Gives GPUI's view its window's keyboard. Called wherever the app asks GPUI
/// to focus something, at that moment: AppKit's keyboard follows GPUI's focus
/// as the Swift app's makeFirstResponder does, even when it's the same box
/// again (a picture dropped on the composer while a page had the keyboard),
/// and a page clicked after the request keeps it. GPUI's view never takes it
/// back by itself. `focus_requests_take_the_keyboard` checks every request
/// does this.
pub(crate) fn keyboard_to_app(window: &Window) {
    if let Some(view) = native_view(window) {
        // SAFETY: the content view of `window`, open while it's borrowed
        // here, on the main thread.
        unsafe { threadbear_web::take_keyboard(view) };
    }
}

/// The automation's `native-keys`: `text` typed through AppKit, so the keys
/// go wherever AppKit sends a person's (`keyboard` in the dump).
pub(crate) fn send_keys(
    window: AnyWindowHandle,
    text: &str,
    cx: &mut AsyncApp,
) -> Result<(), String> {
    let view = cx
        .update_window(window, |_, window, _| {
            native_view(window).map(|v| v as usize)
        })
        .map_err(|e| e.to_string())?
        .ok_or("the window has no view")?;
    // SAFETY: the content view of `window`, read just now in this task on the
    // main thread, with nothing awaited in between for it to close.
    unsafe { threadbear_web::send_keys(view as *mut c_void, text) };
    Ok(())
}

/// AppKit shortcut delivery, outside a window borrow so key equivalents can
/// reenter GPUI safely. Unlike the GPUI test helpers this forces no frame.
pub(crate) fn send_shortcut(
    window: AnyWindowHandle,
    code: u16,
    text: &str,
    modifiers: u32,
    cx: &mut AsyncApp,
) -> Result<(), String> {
    let view = cx
        .update_window(window, |_, window, _| {
            native_view(window).map(|v| v as usize)
        })
        .map_err(|e| e.to_string())?
        .ok_or("the window has no view")?;
    // SAFETY: this open window's view was read immediately above on the
    // main thread; nothing awaits between reading it and sending the event.
    unsafe { threadbear_web::send_shortcut(view as *mut c_void, code, text, modifiers) };
    Ok(())
}

/// The automation's `native-click`: a click at (`x`, `y`) in the window,
/// through AppKit.
/// Says what AppKit hit, and where the pages' views are in the window.
pub(crate) fn send_click(
    window: AnyWindowHandle,
    x: f32,
    y: f32,
    cx: &mut AsyncApp,
) -> Result<String, String> {
    let view = cx
        .update_window(window, |_, window, _| {
            native_view(window).map(|v| v as usize)
        })
        .map_err(|e| e.to_string())?
        .ok_or("the window has no view")?;
    // SAFETY: the content view of `window`, read just now in this task on the
    // main thread, with nothing awaited in between for it to close.
    Ok(unsafe { threadbear_web::send_click(view as *mut c_void, x, y) })
}

/// Who has the main window's keyboard, for the dump: "app" (GPUI's own
/// view), "page", "hidden page", "window" (nobody) or "other".
pub(crate) fn keyboard_dump(window: &Window) -> Value {
    json!(
        // SAFETY: null or the content view of `window`, open while it's
        // borrowed here, on the main thread.
        unsafe {
            threadbear_web::keyboard_holder(native_view(window).unwrap_or(std::ptr::null_mut()))
        }
        .name()
    )
}

fn sweep(
    frame: u64,
    menu_at: Option<Point<Pixels>>,
    popover: bool,
    window: &mut Window,
    cx: &mut App,
) {
    let modal = window.has_active_dialog(cx) || window.has_active_sheet(cx) || popover;
    // The kit's menus wherever they are, including ones the app doesn't
    // place itself (a panel tab's right-click menu is the dock's): without
    // them that menu opened behind the page (Mike, 13 Nov).
    let kit_menus = crate::media_view::open_menus(window, cx);
    // A review beside the thread has a page's view of its own, placed by the
    // same rules (review_window/pane.rs).
    {
        let under_kit_menu = Cell::new(false);
        let covered = |b: Bounds<Pixels>| {
            let menu_over = menu_at
                .is_some_and(|at| at.x + px(300.) > b.origin.x && at.x < b.origin.x + b.size.width);
            let kit_over = kit_menus.iter().any(|m| {
                m.size.width <= px(0.)
                    || (m.origin.x < b.origin.x + b.size.width
                        && m.origin.x + m.size.width > b.origin.x)
            });
            under_kit_menu.set(under_kit_menu.get() || kit_over);
            modal || menu_over || kit_over
        };
        crate::review_window::sweep_review_panes(frame, &covered, window, cx);
        if under_kit_menu.get() {
            crate::media_view::look_again_soon(window, cx);
        }
    }
    let Some(panels) = panels(cx) else { return };
    let height = f32::from(window.viewport_size().height);
    let mut covered_any = false;
    let mut kit_covered = false;
    // The one inspector's page, sampled before the page loop: the loop's
    // existing stamp already says whether its page was placed, so leaving is
    // a check of that stamp, not another scan of every page.
    let inspector_page = panels
        .read(cx)
        .inspector
        .borrow()
        .owner()
        .map(|owner| owner.page);
    let mut inspector_left = false;
    let mut story_flipped = false;
    for kept in &panels.read(cx).pages {
        let (mut stamp, mut b) = kept.drawn.get();
        if stamp != frame {
            if let Some(at) = card_replayed(&kept.drawn, frame) {
                (stamp, b) = (frame, at);
            }
        }
        let placed = stamp == frame;
        // `covered` below is a menu, popover or dialog over a page that was
        // still placed: it is not a departure and must not close the
        // inspector. Only a page that was not placed leaves.
        if !placed && inspector_page == Some(WebPanels::inspector_page(&kept.page)) {
            inspector_left = true;
        }
        // A menu opens down and to the right of where it was asked for, about
        // this wide: one reaching the page's column covers it.
        let menu_over = menu_at
            .is_some_and(|at| at.x + px(300.) > b.origin.x && at.x < b.origin.x + b.size.width);
        // One not drawn yet could be anywhere, so it covers the page until
        // its first frame says where it is.
        let kit_over = kit_menus.iter().any(|m| {
            m.size.width <= px(0.)
                || (m.origin.x < b.origin.x + b.size.width
                    && m.origin.x + m.size.width > b.origin.x)
        });
        let covered = modal || menu_over || kit_over;
        let was_hidden = kept.page.hidden();
        covered_any |= covered && stamp == frame;
        kit_covered |= kit_over && stamp == frame;
        if stamp == frame
            && !covered
            && f32::from(b.size.width) >= 1.
            && f32::from(b.size.height) >= 1.
        {
            kept.page.set_bounds(
                f32::from(b.origin.x),
                f32::from(b.origin.y),
                f32::from(b.size.width),
                f32::from(b.size.height),
                height,
            );
            kept.page
                .set_comment_cover(browser_comment_cover(&kept.page, frame).map(|note| {
                    (
                        f32::from(note.origin.x - b.origin.x),
                        f32::from(note.origin.y - b.origin.y),
                        f32::from(note.size.width),
                        f32::from(note.size.height),
                    )
                }));
            kept.page.set_hidden(false);
            window.add_tooltip_exclusion(b);
        } else {
            kept.page.set_comment_cover(None);
            kept.page.set_hidden(true);
        }
        // A story's page coming or going changes the box's chip
        // (story_chip.rs), which this frame has already drawn.
        if was_hidden != kept.page.hidden()
            && crate::story_chip::story_of(&kept.page.address(), &kept.page.title()).is_some()
        {
            story_flipped = true;
        }
    }
    if story_flipped {
        cx.defer(|cx| cx.refresh_windows());
    }
    if let Some(leaving_page) = inspector_page.filter(|_| inspector_left) {
        panels.update(cx, |p, _| {
            let owner = p.inspector.borrow_mut().leaves(false, leaving_page);
            if let Some(owner) = owner {
                p.close_inspector_owner(owner);
            }
        });
    }
    if kit_covered {
        crate::media_view::look_again_soon(window, cx);
    }
    if panels.read(cx).covered != covered_any {
        panels.update(cx, |p, _| p.covered = covered_any);
    }
    // A page's view that had the keyboard and went out of sight (⌘N's
    // new-thread page, another thread, a menu over it) leaves it with the
    // window itself, which beeps at every letter while GPUI draws its caret
    // and ⌘V still reaches GPUI (Mike, 12 Nov, a dictated paste and then
    // nothing he typed; features/tools/real-typing.ts plays it with real keys).
    // SAFETY: null or the content view of `window`, open while it's borrowed
    // here, on the main thread.
    let holder = unsafe {
        threadbear_web::keyboard_holder(native_view(window).unwrap_or(std::ptr::null_mut()))
    };
    if reclaim_keyboard(holder) {
        keyboard_to_app(window);
    }
}

/// The window's own view, a page's parent.
pub(crate) fn native_view(window: &Window) -> Option<*mut c_void> {
    #[cfg(target_os = "macos")]
    {
        use raw_window_handle::{HasWindowHandle, RawWindowHandle};
        let handle = HasWindowHandle::window_handle(window).ok()?;
        match handle.as_raw() {
            RawWindowHandle::AppKit(h) => Some(h.ns_view.as_ptr()),
            _ => None,
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = window;
        None
    }
}

// ---------------------------------------------------------------- the pool

impl WebPanels {
    /// The page for `key`, moved to the end as the one used last.
    fn touch(&mut self, key: &str) -> Option<Rc<Cell<(u64, Bounds<Pixels>)>>> {
        let at = self.pages.iter().position(|k| k.key == key)?;
        let kept = self.pages.remove(at);
        let drawn = kept.drawn.clone();
        self.pages.push(kept);
        Some(drawn)
    }

    fn page(&self, key: &str) -> Option<&Rc<PanelPage>> {
        self.pages.iter().find(|k| k.key == key).map(|k| &k.page)
    }

    /// What the human inspector may open, and the exact page it belongs to.
    /// The checks are the same ones the menu draws and the fixture asks about.
    /// A loading page and the requested tab's initial `about:blank` are not a
    /// committed page: only the address CEF settled on is inspected.
    fn inspector_request<'a>(
        &'a self,
        thread: &'a str,
        id: &'a str,
    ) -> (browser_inspector::Request<'a>, Option<Rc<PanelPage>>) {
        let tab = self.browser_tabs.get(thread, id);
        let selected = self.browser_tabs.selected.get(thread).map(String::as_str);
        let page = self.page(&browser_key(thread, id)).cloned();
        let address = page
            .as_ref()
            .map(|page| page.address())
            .filter(|address| !address.is_empty());
        let loading = page.as_ref().is_some_and(|page| page.loading());
        let committed = !loading
            && address
                .as_deref()
                .is_some_and(|address| address != "about:blank");
        let web = committed
            && address
                .as_deref()
                .is_some_and(|address| threadbear_web::site(address).is_some());
        let request = browser_inspector::Request {
            thread,
            selected,
            requested: id,
            tab_thread: tab.map(|_| thread),
            closed: tab.is_none_or(|tab| tab.control.closed.get()),
            page_ready: committed,
            web,
            browser_page: page.as_ref().is_some_and(|page| page.is_browser_page()),
        };
        (request, page)
    }

    fn inspector_page(page: &Rc<PanelPage>) -> usize {
        Rc::as_ptr(page) as usize
    }

    #[cfg(target_os = "macos")]
    pub(crate) fn site_data_busy(&self, thread: &str, tab: &str) -> bool {
        self.site_data.busy(thread, tab)
    }

    #[cfg(target_os = "macos")]
    pub(crate) fn begin_site_data(&mut self, thread: &str, tab: &str) -> Option<u64> {
        self.site_data.begin(thread, tab)
    }

    #[cfg(target_os = "macos")]
    pub(crate) fn mark_site_data_sending(&mut self, thread: &str, tab: &str, token: u64) -> bool {
        self.site_data.sending(thread, tab, token)
    }

    #[cfg(target_os = "macos")]
    pub(crate) fn site_data_sending(&self, thread: &str, tab: &str, token: u64) -> bool {
        self.site_data.is_sending(thread, tab, token)
    }

    #[cfg(target_os = "macos")]
    pub(crate) fn end_site_data(&mut self, thread: &str, tab: &str, token: u64) {
        self.site_data.end(thread, tab, token);
    }

    /// Closes the page, releases the agent gate and forgets the owner. The
    /// page close is exact: a replacement page at the same tab is only
    /// released, never asked to close another page's inspector.
    fn close_inspector_owner(&self, owner: browser_inspector::Owner) {
        let page = self.page(&browser_key(&owner.thread, &owner.tab)).cloned();
        if let Some(page) = page {
            if Self::inspector_page(&page) == owner.page {
                browser_inspector::close_if_open(&page);
            }
        }
        if let Some(tab) = self.browser_tabs.get(&owner.thread, &owner.tab) {
            tab.control.set_inspected(false);
        }
    }

    fn close_inspector_page(&self, thread: &str, tab: &str, page: &Rc<PanelPage>) -> bool {
        let owner = self
            .inspector
            .borrow_mut()
            .close_page(thread, tab, Self::inspector_page(page));
        if let Some(owner) = owner {
            self.close_inspector_owner(owner);
            true
        } else {
            false
        }
    }

    fn close_inspector_tab(&self, thread: &str, tab: &str) {
        let owner = self.inspector.borrow_mut().close_tab(thread, tab);
        if let Some(owner) = owner {
            self.close_inspector_owner(owner);
        }
    }

    /// Closes whichever page holds the one inspector before another opens.
    fn close_previous_inspector(&self) {
        let owner = self.inspector.borrow_mut().close();
        if let Some(owner) = owner {
            self.close_inspector_owner(owner);
        }
    }

    /// Makes the page for `key` in `parent`, closing the one used longest ago
    /// if that makes more than four.
    fn make(
        &mut self,
        key: String,
        url: String,
        kind: PanelKind,
        parent: *mut c_void,
        window: gpui_kit::AnyWindowHandle,
        cx: &mut Context<Self>,
    ) {
        #[cfg(target_os = "macos")]
        if self.pending_named.contains_key(&key) {
            return;
        }
        if !self.making.remove(&key) || self.page(&key).is_some() {
            return;
        }
        #[cfg(not(target_os = "macos"))]
        let _ = window;
        let url = self.browser_urls.get(&key).cloned().unwrap_or(url);
        #[cfg(target_os = "macos")]
        let file_host = key
            .strip_prefix("browser:")
            .and_then(|rest| rest.rsplit_once(':'))
            .and_then(|(thread, id)| self.browser_tabs.get(thread, id))
            .map(|tab| Arc::clone(&tab.file_host) as Arc<dyn threadbear_web::FileAttachmentHost>);
        #[cfg(target_os = "macos")]
        let opened = match self.named_tab(&key) {
            Some((thread, id, Some(binding))) => {
                match self.prepare_named_page(&thread, &id, &binding, file_host, cx) {
                    Ok(prepared) => match prepared.ready_now() {
                        Some(Ok(())) => prepared.open(parent, &url).map_err(named_host_error),
                        Some(Err(error)) => Err(named_host_error(error)),
                        None => {
                            let generation = binding.generation();
                            self.pending_named.insert(
                                key.clone(),
                                PendingNamedPage {
                                    prepared,
                                    window,
                                    url,
                                    thread,
                                    tab: id,
                                    generation,
                                },
                            );
                            self.spawn_pending_named(key.clone(), cx);
                            return;
                        }
                    },
                    Err(why) => Err(why),
                }
            }
            Some(_) => Err("A named Browser context could not be created.".to_owned()),
            None => match self.isolated_tab(&key) {
                Some((thread, id)) => {
                    self.open_isolated_page(parent, &url, thread, id, file_host, cx)
                }
                None => PanelPage::open_with_file_host(parent, &url, kind, file_host),
            },
        };
        #[cfg(not(target_os = "macos"))]
        let opened = match self.isolated_tab(&key) {
            Some((thread, id)) => self.open_isolated_page(parent, &url, thread, id, cx),
            None => PanelPage::open(parent, &url, kind),
        };
        match opened {
            Ok((page, events)) => self.keep_page(key, page, events, cx),
            Err(why) => {
                let reason = if key.starts_with("owner-memory:") {
                    "Could not open conversation memory".to_owned()
                } else {
                    why
                };
                self.failed.insert(key, reason);
                cx.notify();
            }
        }
    }

    /// Keeps one made page and follows what it says, as `make` did inline.
    fn keep_page(
        &mut self,
        key: String,
        page: PanelPage,
        mut events: futures::channel::mpsc::UnboundedReceiver<PanelEvent>,
        cx: &mut Context<Self>,
    ) {
        let named = key.clone();
        let task = cx.spawn(async move |this, cx| {
            while let Some(event) = events.next().await {
                if this
                    .update(cx, |p, cx| p.page_said(&named, event, cx))
                    .is_err()
                {
                    break;
                }
            }
        });
        if let Some(to) = self.visits.remove(&key) {
            page.visit(&to);
        }
        self.failed.remove(&key);
        self.making.remove(&key);
        self.pages.push(Kept {
            key,
            page: Rc::new(page),
            drawn: Rc::new(Cell::new((0, Bounds::default()))),
            _events: task,
            focus_events: 0,
        });
        let ephemeral = |page: &Kept| !page.key.starts_with("browser:");
        if self.pages.iter().filter(|page| ephemeral(page)).count() > CAPACITY {
            if let Some(oldest) = self.pages.iter().position(ephemeral) {
                self.pages.remove(oldest).page.set_hidden(true);
            }
        }
    }

    #[cfg(target_os = "macos")]
    fn prepare_named_page(
        &mut self,
        thread: &str,
        id: &str,
        binding: &named_profiles::NamedBinding,
        file_host: Option<Arc<dyn threadbear_web::FileAttachmentHost>>,
        cx: &App,
    ) -> Result<PreparedPage, String> {
        let owner = OwnerId::parse(thread).map_err(|_| named_stage_error())?;
        let tab = TabId::parse(id).map_err(|_| named_stage_error())?;
        let root = web_runtime::runtime(cx)
            .and_then(|runtime| {
                runtime
                    .read(cx)
                    .layout
                    .as_ref()
                    .map(|layout| layout.profile())
            })
            .ok_or_else(named_stage_error)?;
        self.named_profiles
            .ensure_host(&root)
            .map_err(|_| named_stage_error())?;
        self.named_profiles
            .prepare_page_with_file_host(&owner, binding, tab, file_host)
            .map_err(named_profile_error)
    }

    /// Waits for one pending named context without blocking this frame. The
    /// task only observes the context's shared readiness; the lease and
    /// context stay in `pending_named`, so closing the tab can release them
    /// before the callback fires.
    #[cfg(target_os = "macos")]
    fn spawn_pending_named(&mut self, key: String, cx: &mut Context<Self>) {
        let Some(pending) = self.pending_named.get(&key) else {
            return;
        };
        let ready = pending.prepared.ready();
        let window = pending.window;
        let panels = cx.entity();
        let task_key = key.clone();
        cx.spawn(async move |_, cx| {
            let outcome = wait_named_ready(ready, NAMED_CONTEXT_TIMEOUT, cx).await;
            let updated = window.update(cx, |_, window, cx| {
                panels.update(cx, |p, cx| {
                    p.finish_pending_named(&task_key, outcome, window, cx)
                })
            });
            if updated.is_err() {
                panels.update(cx, |p, _| {
                    p.pending_named.remove(&task_key);
                    p.making.remove(&task_key);
                    p.failed
                        .insert(task_key, "The Browser's window is unavailable.".to_owned());
                });
            }
        })
        .detach();
    }

    /// Finishes the pending page of a direct agent open from the same map a
    /// frame-driven restore uses, so closing either releases the same lease.
    #[cfg(target_os = "macos")]
    fn finish_direct_named(
        &mut self,
        key: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<BrowserTab, String> {
        let Some(pending) = self.pending_named.remove(key) else {
            self.making.remove(key);
            return Err("The Browser tab closed before its named profile started.".into());
        };
        let opened = self.complete_named_page(pending, window, cx);
        cx.notify();
        opened
    }

    #[cfg(target_os = "macos")]
    fn finish_pending_named(
        &mut self,
        key: &str,
        outcome: NamedReady,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(pending) = self.pending_named.remove(key) else {
            return;
        };
        if self
            .browser_tabs
            .get(&pending.thread, &pending.tab)
            .is_none()
        {
            self.making.remove(key);
            return;
        }
        match outcome {
            NamedReady::Ready => {
                let thread = pending.thread.clone();
                let tab = pending.tab.clone();
                if let Err(reason) = self.complete_named_page(pending, window, cx) {
                    self.making.remove(key);
                    if self.browser_tabs.get(&thread, &tab).is_some() {
                        self.failed.insert(key.to_owned(), reason);
                    }
                }
            }
            other => {
                self.making.remove(key);
                self.failed.insert(key.to_owned(), other.message());
            }
        }
        cx.notify();
    }

    /// Finishes one prepared named page after a fresh check of the tab, its
    /// binding generation, its lease and the window. The page starts at
    /// `about:blank`; `url` loads only after all of those still hold.
    #[cfg(target_os = "macos")]
    fn complete_named_page(
        &mut self,
        pending: PendingNamedPage,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<BrowserTab, String> {
        let PendingNamedPage {
            prepared,
            url,
            thread,
            tab,
            generation,
            ..
        } = pending;
        let key = browser_key(&thread, &tab);
        let Some(current) = self.browser_tabs.get(&thread, &tab).cloned() else {
            return Err("The Browser tab closed before its named profile started.".into());
        };
        if current.control.closed.get() {
            return Err("The Browser tab closed before its named profile started.".into());
        }
        if current.binding.as_ref().map(|binding| binding.generation()) != Some(generation) {
            return Err("The Browser tab's profile binding changed before it started.".into());
        }
        if !prepared.lease_current() {
            return Err("The Browser tab's profile lease changed before it started.".into());
        }
        let parent = native_view(window)
            .ok_or_else(|| "The Browser's window has no native view.".to_owned())?;
        let (page, events) = prepared
            .open(parent, "about:blank")
            .map_err(named_host_error)?;
        let Some(current) = self.browser_tabs.get(&thread, &tab).cloned() else {
            return Err("The Browser tab closed before its named profile started.".into());
        };
        if current.control.closed.get() {
            return Err("The Browser tab closed before its named profile started.".into());
        }
        page.set_bounds(0., 0., 960., 720., 720.);
        page.begin_direct_action();
        page.load(&url);
        // Put the page in the pool only after its first navigation has been
        // asked for: a frame-driven caller (the selected restored tab) then
        // sees the requested address as soon as the page is available.
        self.keep_page(key, page, events, cx);
        Ok(current)
    }

    fn isolated_tab<'a>(&self, key: &'a str) -> Option<(&'a str, &'a str)> {
        let (thread, id) = key.strip_prefix("browser:")?.rsplit_once(':')?;
        let tab = self.browser_tabs.get(thread, id)?;
        #[cfg(target_os = "macos")]
        let named = tab.profile.is_some();
        #[cfg(not(target_os = "macos"))]
        let named = false;
        (!named && tab.isolated).then_some((thread, id))
    }

    #[cfg(target_os = "macos")]
    fn named_tab(
        &self,
        key: &str,
    ) -> Option<(String, String, Option<named_profiles::NamedBinding>)> {
        let (thread, id) = key.strip_prefix("browser:")?.rsplit_once(':')?;
        let tab = self.browser_tabs.get(thread, id)?;
        tab.binding
            .as_ref()
            .map(|_| (thread.to_owned(), id.to_owned(), tab.binding.clone()))
    }

    #[cfg(target_os = "macos")]
    fn open_isolated_page(
        &mut self,
        parent: *mut c_void,
        url: &str,
        thread: &str,
        id: &str,
        file_host: Option<Arc<dyn threadbear_web::FileAttachmentHost>>,
        cx: &App,
    ) -> Result<
        (
            PanelPage,
            futures::channel::mpsc::UnboundedReceiver<PanelEvent>,
        ),
        String,
    > {
        use threadbear_core::browser_data::{OwnerId, ProfileId, ProfileLabel, TabId};
        use threadbear_web::ProfileSelection;

        let fail = || "An isolated Browser context could not be created.".to_owned();
        let owner = OwnerId::parse(thread).map_err(|_| fail())?;
        let tab = TabId::parse(id).map_err(|_| fail())?;
        let profile = ProfileId::parse(id).map_err(|_| fail())?;
        let label = ProfileLabel::parse("Temporary Browser tab").map_err(|_| fail())?;
        let root = web_runtime::runtime(cx)
            .and_then(|runtime| {
                runtime
                    .read(cx)
                    .layout
                    .as_ref()
                    .map(|layout| layout.profile())
            })
            .ok_or_else(fail)?;
        // Only the host is needed here. A corrupt named metadata file must not
        // stop ordinary temporary tabs from opening.
        self.named_profiles.ensure_host(&root).map_err(|_| fail())?;
        let host = self.named_profiles.host().ok_or_else(fail)?;
        host.add_isolated(profile.clone(), label, owner.clone(), tab.clone())
            .map_err(|_| fail())?;
        host.open_page_with_file_host(
            parent,
            url,
            ProfileSelection::new(tab, owner, profile),
            file_host,
        )
        .map_err(|_| fail())
    }

    #[cfg(not(target_os = "macos"))]
    fn open_isolated_page(
        &mut self,
        _parent: *mut c_void,
        _url: &str,
        _thread: &str,
        _id: &str,
        _cx: &App,
    ) -> Result<
        (
            PanelPage,
            futures::channel::mpsc::UnboundedReceiver<PanelEvent>,
        ),
        String,
    > {
        Err("Isolated Browser tabs are unavailable on this platform.".into())
    }

    fn page_said(&mut self, key: &str, event: PanelEvent, cx: &mut Context<Self>) {
        match event {
            PanelEvent::Leave(url) => {
                if key.starts_with("owner-memory:") {
                    return;
                }
                // As a link from a highlight goes: the browser, for now (the
                // Swift app can also open it over the panel, with Back).
                self.left.push(url.clone());
                if self.left.len() > 20 {
                    self.left.remove(0);
                }
                crate::open_gate::open_web(&url, cx);
            }
            PanelEvent::Changed => {
                #[cfg(target_os = "macos")]
                if self
                    .page(key)
                    .is_some_and(|page| page.auth_request().is_none())
                {
                    self.auth_forms.remove(key);
                }
                if key.starts_with("browser:") {
                    let current = self.page(key).filter(|p| !p.loading()).map(|p| {
                        if let Some((thread, id)) =
                            key.trim_start_matches("browser:").rsplit_once(':')
                        {
                            if let Some(tab) = self.browser_tabs.get(thread, id) {
                                tab.control.observed_load(p.loads());
                                p.block_browser_input(tab.control.mutating());
                            }
                        }
                        p.address()
                    });
                    if let Some(url) = current.filter(|url| threadbear_web::site(url).is_some()) {
                        self.browser_urls.insert(key.to_owned(), url);
                    }
                }
                // A move to another story changes the box's chip (story_chip.rs).
                if let Some(page) = self.page(key) {
                    if crate::story_chip::moved(key, &page.address(), &page.title()) {
                        cx.refresh_windows();
                    }
                }
            }
            PanelEvent::Focused => {
                if let Some(page) = self.pages.iter_mut().find(|page| page.key == key) {
                    page.focus_events += 1;
                }
            }
        }
        cx.notify();
    }

    /// Drops a page (New deploy key): the next look makes a fresh one.
    fn forget(&mut self, key: &str) {
        // Out of sight now: the frame that drew it may hold on to it a
        // moment longer, and the sweep no longer sees it.
        for kept in self.pages.iter().filter(|k| k.key == key) {
            kept.page.set_hidden(true);
        }
        self.pages.retain(|k| k.key != key);
        self.failed.remove(key);
        self.making.remove(key);
        #[cfg(target_os = "macos")]
        self.pending_named.remove(key);
        #[cfg(target_os = "macos")]
        self.auth_forms.remove(key);
    }
}

/// The Storybook story on a url panel beside `thread` that's showing now,
/// for the box's chip (story_chip.rs).
pub(crate) fn story_beside(thread: &ThreadSummary, cx: &App) -> Option<crate::story_chip::Story> {
    let panels = panels(cx)?;
    let pool = panels.read(cx);
    thread
        .panels()
        .into_iter()
        .filter(|p| p.kind == "url" && p.convex.is_none())
        .filter_map(|p| p.url)
        .find_map(|url| {
            [false, true].into_iter().find_map(|pinned| {
                let page = pool.page(&page_key(url.clone(), pinned))?;
                if page.hidden() {
                    return None;
                }
                crate::story_chip::story_of(&page.address(), &page.title())
            })
        })
}

/// The thread's url panel on `url`'s site (scheme, host and port), so a
/// link to it opens there rather than in the browser: a Storybook story
/// beside the thread, say.
pub(crate) fn panel_for_link(
    thread: &ThreadSummary,
    url: &str,
) -> Option<threadbear_core::highlights::Panel> {
    let want = threadbear_web::site(url)?;
    thread
        .panels()
        .into_iter()
        .filter(|p| p.kind == "url" && p.convex.is_none())
        .find(|p| p.url.as_deref().and_then(threadbear_web::site).as_ref() == Some(&want))
}

/// Takes the url panel `panel_id` beside `thread` to `url`, a page of its
/// own site, as a link in it would: now if its page is made, else once it
/// is. Reload still goes back to the panel's own page.
pub(crate) fn visit(thread: &ThreadSummary, panel_id: &str, url: &str, cx: &mut App) {
    let Some(key) = thread
        .panels()
        .into_iter()
        .find(|p| p.id == panel_id && p.kind == "url" && p.convex.is_none())
        .and_then(|p| p.url)
        .filter(|u| !u.trim().is_empty())
    else {
        return;
    };
    let Some(panels) = panels(cx) else { return };
    panels.update(cx, |pool, _| {
        if let Some(page) = pool.page(&pinned_key(&key)) {
            page.visit(url);
        }
        match pool.page(&key) {
            Some(page) => page.visit(url),
            None => {
                pool.visits.insert(key, url.to_owned());
            }
        }
    });
}

/// show_panel's `reload` (`reloadRequested`): a url panel's page back to
/// its own address, so what the agent just changed is what Mike sees (the
/// app closes a preview opened over it). A page not made yet loads fresh
/// when it's drawn, so there's nothing to do for it.
pub(crate) fn reload_requested(thread: &ThreadSummary, panel_id: &str, cx: &mut App) {
    let Some(panel) = thread
        .panels()
        .into_iter()
        .find(|p| p.id == panel_id && p.kind == "url")
    else {
        return;
    };
    let Some(panels) = panels(cx) else { return };
    let key = match &panel.convex {
        Some(configured) => format!("convex:{}", panels.read(cx).selected(configured)),
        None => match panel.url.clone().filter(|u| !u.trim().is_empty()) {
            Some(url) => url,
            None => return,
        },
    };
    // And a pinned copy's (pinned_panels.rs), which is a page of its own.
    for key in [pinned_key(&key), key] {
        if let Some(page) = panels.read(cx).page(&key).cloned() {
            page.reload();
        }
    }
}

/// A pinned panel's page is its own, apart from the same page in the
/// ordinary panel (two threads in one Convex project, say), as one page can
/// only be placed in one slot a frame.
pub(crate) fn pinned_key(key: &str) -> String {
    format!("pin:{key}")
}

fn page_key(key: String, pinned: bool) -> String {
    if pinned {
        pinned_key(&key)
    } else {
        key
    }
}

/// The common placement context for a page slot.
struct Slot<'a> {
    panels: &'a Entity<WebPanels>,
    key: &'a str,
    url: &'a str,
    parent: *mut c_void,
    window: gpui_kit::AnyWindowHandle,
    open: Option<Opener>,
}

/// The pane's slot for a page: a page kept from before, placed here this
/// frame, or (the first time) one made just after it. `parent` is the
/// window's view.
fn slot(scope: Slot<'_>, kind: impl FnOnce() -> PanelKind, cx: &mut App) -> AnyElement {
    let Slot {
        panels,
        key,
        url,
        parent,
        window,
        open,
    } = scope;
    if let Some(drawn) = panels.update(cx, |p, _| p.touch(key)) {
        return canvas(
            move |bounds, window, _| {
                // A drag ghost is just a visual copy, and a native page
                // can't fade with its surrounding panel.
                if MAIN.with(|main| main.get().ghost) || window.element_opacity() < 0.999 {
                    return;
                }
                let drawn = Rc::clone(&drawn);
                let place = move || drawn.set((frame_now(), bounds));
                place();
                // A cached GPUI pane can replay its layout without running
                // this canvas again. Its native page is still in that frame.
                window.on_prepaint_replay(place);
            },
            |_, _, _, _| {},
        )
        .size_full()
        .into_any_element();
    }
    if let Some(why) = panels.read(cx).failed.get(key).cloned() {
        return away(&format!("Couldn't show this page: {why}"), open, cx);
    }
    if panels.update(cx, |p, _| p.making.insert(key.to_owned())) {
        let (panels, key, url, kind) = (panels.clone(), key.to_owned(), url.to_owned(), kind());
        // After this frame: Chromium makes its view as it's asked, which
        // shouldn't happen in the middle of the app's drawing.
        cx.defer(move |cx| panels.update(cx, |p, cx| p.make(key, url, kind, parent, window, cx)));
    }
    div().size_full().into_any_element()
}

thread_local! {
    /// What the pane's local page last found, for the dump.
    static LOCAL_PAGE: std::cell::RefCell<String> = const { std::cell::RefCell::new(String::new()) };
}

/// A local web page in the pane (`file.htmlpreview`), sealed: a page of the
/// pool like a panel's, but in the sealed context, reading only its own
/// folder's named assets (threadbear_web::preview_rules), with its scripts on
/// only for `scripts_for`'s bytes. `real` is the file the open gate found;
/// `opened` makes opening it again a fresh page, read again.
pub(crate) fn local_page(
    real: &str,
    scripts_for: Option<&str>,
    opened: u64,
    main: bool,
    window: &mut Window,
    cx: &mut App,
) -> AnyElement {
    sealed_page(
        &preview_key(real, scripts_for, opened),
        real,
        scripts_for,
        false,
        false,
        main,
        window,
        cx,
    )
}

/// A live page's card in the transcript (live_pages.rs): the same sealed
/// page with its scripts on for `digest`'s bytes, a fresh one for each Run
/// (`run`). Shown only while the whole card is inside the transcript: its
/// native view can't be cut to the scrolled list, so partly out it hides,
/// and Chromium pauses a hidden page. `in_pane`: the same page opened big in
/// the side pane (Full size), placed whole as the pane's other pages are.
pub(crate) fn live_page(
    real: &str,
    digest: &str,
    run: u64,
    in_pane: bool,
    main: bool,
    window: &mut Window,
    cx: &mut App,
) -> AnyElement {
    sealed_page(
        &live_key(real, digest, run),
        real,
        Some(digest),
        !in_pane,
        true,
        main,
        window,
        cx,
    )
}

thread_local! {
    /// The height, in points, each transcript last showed a running live
    /// page's card in, by the transcript's list, and the transcript being
    /// laid out now (`transcript_mark`). Each its own: two transcripts with a
    /// card for one page (the thread and one in a panel beside it) would
    /// otherwise overwrite one number with theirs each frame, each asking for
    /// a fresh layout, every frame (Codex's and Gemini's review, 25 Nov).
    static LIVE_ROOM: std::cell::RefCell<HashMap<EntityId, f32>> =
        std::cell::RefCell::new(HashMap::new());
    static TRANSCRIPT: Cell<Option<EntityId>> = const { Cell::new(None) };
    /// The main panel's frames (shell.rs, a cached view), from `main_panel_mark`.
    static MAIN: Cell<MainFrames> = const { Cell::new(MainFrames { laid_out: 0, drawn: 0, opaque: false, inside: false, ghost: false }) };
    /// The running live page's card as the main panel's last layout painted
    /// it: its page, that layout's frame, and where.
    static CARD: std::cell::RefCell<Option<(Rc<Cell<(u64, Bounds<Pixels>)>>, u64, Bounds<Pixels>)>> =
        const { std::cell::RefCell::new(None) };
}

#[derive(Clone, Copy)]
struct MainFrames {
    /// The last frame it was laid out afresh, and the last it was drawn at
    /// all (afresh or replayed from GPUI's cache), and whether fully opaque
    /// then (a drag dims it).
    laid_out: u64,
    drawn: u64,
    opaque: bool,
    /// Between its start and end marks as it's laid out, and inside the
    /// drag ghost's copy of it.
    inside: bool,
    ghost: bool,
}

/// Where `main_panel_mark` goes.
#[derive(Clone, Copy)]
pub(crate) enum MainMark {
    /// First and last inside the main panel's cached view, so they run only
    /// when it's laid out afresh.
    Start,
    End,
    /// Beside the cached view, so it runs whenever the panel's drawn.
    Drawn,
    /// Around the drag ghost's copy, which places nothing.
    GhostStart,
    GhostEnd,
}

/// Marks for the main panel's frames. On a frame that only redraws something
/// else (a running thread's spinner, the sidebar's ticking "20s") GPUI replays
/// the cached panel as it was, so a live page's card never places its page;
/// `sweep` then leaves the page where that layout painted it rather than
/// hiding it. Without this the page blinked on and off (Mike, 25 Nov).
pub(crate) fn main_panel_mark(mark: MainMark) -> AnyElement {
    canvas(
        move |_, window, _| {
            let frame = frame_now();
            let mut m = MAIN.with(Cell::get);
            match mark {
                MainMark::Start => {
                    m.laid_out = frame;
                    m.inside = true;
                    CARD.with(|c| c.borrow_mut().take());
                }
                MainMark::End => m.inside = false,
                MainMark::Drawn => {
                    m.drawn = frame;
                    m.opaque = window.element_opacity() >= 0.999;
                }
                MainMark::GhostStart => m.ghost = true,
                MainMark::GhostEnd => m.ghost = false,
            }
            MAIN.with(|c| c.set(m));
        },
        |_, _, _, _| {},
    )
    .absolute()
    .size_0()
    .into_any_element()
}

/// Where `drawn`'s card was painted in the main panel's last layout, if this
/// frame drew that layout again from GPUI's cache, fully opaque.
fn card_replayed(drawn: &Rc<Cell<(u64, Bounds<Pixels>)>>, frame: u64) -> Option<Bounds<Pixels>> {
    let m = MAIN.with(Cell::get);
    if m.drawn != frame || !m.opaque || m.laid_out == frame {
        return None;
    }
    CARD.with(|c| match &*c.borrow() {
        Some((card, at, bounds)) if *at == m.laid_out && Rc::ptr_eq(card, drawn) => Some(*bounds),
        _ => None,
    })
}

/// How tall the transcript is where a live page last ran, if one has.
pub(crate) fn live_room() -> Option<f32> {
    let transcript = TRANSCRIPT.with(Cell::get)?;
    LIVE_ROOM.with(|r| r.borrow().get(&transcript).copied())
}

/// Drawn just before a transcript's list (`Some`, its id) and just after
/// (`None`): the list lays its rows out, cards and all, in between, so a
/// card reads and measures its own transcript's room.
pub(crate) fn transcript_mark(transcript: Option<EntityId>) -> AnyElement {
    canvas(
        move |_, _, _| TRANSCRIPT.with(|t| t.set(transcript)),
        |_, _, _, _| {},
    )
    .absolute()
    .size_0()
    .into_any_element()
}

fn preview_key(real: &str, scripts_for: Option<&str>, opened: u64) -> String {
    format!("preview:{opened}:{}:{real}", scripts_for.unwrap_or(""))
}

/// Whether `other` is an earlier opening of the local page `key` opens (the
/// same file, opened before or with its scripts the other way): once this
/// one's made it can't be shown again, so it doesn't wait in the pool with
/// what it holds of the app's picture budget (Gemini, Daybreak 238 review).
fn earlier_preview(key: &str, other: &str) -> bool {
    other != key && preview_file(key).is_some() && preview_file(key) == preview_file(other)
}

/// The file a local page's key opens.
fn preview_file(key: &str) -> Option<&str> {
    key.strip_prefix("preview:")?.splitn(3, ':').nth(2)
}

/// Closes every opening of the local page `real` (its file panel closed):
/// none waits in the pool, holding its share of the app's picture budget
/// (Gemini's third review, Daybreak 238).
pub(crate) fn close_local_pages(real: &str, cx: &mut App) {
    let Some(panels) = panels(cx) else { return };
    panels.update(cx, |p, _| {
        // One asked for this frame isn't made after all.
        p.making.retain(|k| preview_file(k) != Some(real));
        let gone: Vec<String> = p
            .pages
            .iter()
            .map(|k| k.key.clone())
            .filter(|k| preview_file(k) == Some(real))
            .collect();
        for key in gone {
            p.forget(&key);
        }
    });
}

fn live_key(real: &str, digest: &str, run: u64) -> String {
    format!("live:{run}:{digest}:{real}")
}

/// Whether the live page made for this Run has its view hidden now (the
/// sweep hides it each frame its card isn't wholly in sight), or None
/// before it's made.
pub(crate) fn live_page_hidden(real: &str, digest: &str, run: u64, cx: &App) -> Option<bool> {
    let key = live_key(real, digest, run);
    panels(cx)?.read(cx).page(&key).map(|page| page.hidden())
}

/// Closes every live page's view but the one running now, if any: a
/// stopped page doesn't wait in the pool, running hidden.
pub(crate) fn close_live_pages(keep: Option<(&str, &str, u64)>, cx: &mut App) {
    let Some(panels) = panels(cx) else { return };
    let keep = keep.map(|(real, digest, run)| live_key(real, digest, run));
    panels.update(cx, |p, _| {
        // Nor is one asked for this frame made after all (Gemini's fifth review).
        p.making
            .retain(|k| !k.starts_with("live:") || Some(k) == keep.as_ref());
        let gone: Vec<String> = p
            .pages
            .iter()
            .map(|k| k.key.clone())
            .filter(|k| k.starts_with("live:") && Some(k) != keep.as_ref())
            .collect();
        for key in gone {
            p.forget(&key);
        }
    });
}

/// What a placement's paint does to `CARD`.
#[derive(Clone, Copy)]
enum Painted {
    /// Placed whole in the main panel's layout: where a replayed frame leaves it.
    Record,
    /// Placed in the side pane (Full size): no card of it to replay.
    Clear,
    Leave,
}

/// Placed this frame: whole, or (`clip`, a card in a transcript) only if
/// all of it is inside what the window shows of its scrolled parent.
fn placed(drawn: Rc<Cell<(u64, Bounds<Pixels>)>>, clip: bool) -> AnyElement {
    canvas(
        {
            let drawn = drawn.clone();
            move |bounds, window, _| {
                let frame = frame_now();
                let m = MAIN.with(Cell::get);
                // The drag ghost's small copy of the panel, and a panel
                // dimmed under a drag, place nothing and measure nothing: an
                // opaque page over either would hide the drag.
                if window.element_opacity() < 0.999 || (clip && m.ghost) {
                    return Painted::Leave;
                }
                if !clip {
                    drawn.set((frame, bounds));
                    return Painted::Clear;
                }
                // How tall the transcript shows, in points, for the card to
                // fit next frame (`live_room`): the answer card under the
                // reply can leave less room than the card's own height, and
                // then it would never show. Laid out again on the next frame,
                // as asking now, mid-draw, does nothing.
                let mask = window.content_mask().bounds;
                let room = f32::from(mask.size.height) / style::zoom_scale();
                if let Some(transcript) = TRANSCRIPT.with(Cell::get) {
                    let was = LIVE_ROOM.with(|r| r.borrow_mut().insert(transcript, room));
                    if was.is_none_or(|was| (was - room).abs() > 1.) {
                        window.on_next_frame(|window, _| window.refresh());
                    }
                }
                // Partly out of sight it isn't placed. Another card for the
                // same file may be, so this one leaves the page alone.
                if mask.intersect(&bounds) != bounds {
                    return Painted::Leave;
                }
                drawn.set((frame, bounds));
                if m.inside {
                    Painted::Record
                } else {
                    Painted::Leave
                }
            }
        },
        // Painted only for the layout GPUI kept: the place a replayed frame
        // leaves the page (`card_replayed`).
        move |bounds, painted, _, _| {
            CARD.with(|c| {
                let mut c = c.borrow_mut();
                match painted {
                    Painted::Record => *c = Some((drawn.clone(), frame_now(), bounds)),
                    Painted::Clear
                        if c.as_ref()
                            .is_some_and(|(card, _, _)| Rc::ptr_eq(card, &drawn)) =>
                    {
                        *c = None;
                    }
                    _ => {}
                }
            });
        },
    )
    .size_full()
    .into_any_element()
}

#[expect(
    clippy::too_many_arguments,
    reason = "baselined when the lint was turned on (20 Nov 2026); take it off when this is next split up"
)]
fn sealed_page(
    key: &str,
    real: &str,
    scripts_for: Option<&str>,
    clip: bool,
    live: bool,
    main: bool,
    window: &mut Window,
    cx: &mut App,
) -> AnyElement {
    let Some(panels) = panels(cx) else {
        return note("This page can't show here.", cx);
    };
    let parent = match running("hl-page", "this page", main, None, window, cx) {
        Ok(parent) => parent,
        Err(instead) => {
            LOCAL_PAGE.with(|l| *l.borrow_mut() = format!("waiting (main window: {main})"));
            return instead;
        }
    };
    LOCAL_PAGE.with(|l| *l.borrow_mut() = "running".into());
    let key = key.to_owned();
    if let Some(drawn) = panels.update(cx, |p, _| p.touch(&key)) {
        return placed(drawn, clip);
    }
    if let Some(why) = panels.read(cx).failed.get(&key).cloned() {
        return note(&format!("Couldn't show this page: {why}"), cx);
    }
    if panels.update(cx, |p, _| p.making.insert(key.clone())) {
        // A live page gets its own bytes and nothing beside it.
        let site = match (live, scripts_for) {
            (true, Some(digest)) => threadbear_core::local_preview::Site::page_only(
                std::path::Path::new(real),
                digest.to_owned(),
            ),
            _ => threadbear_core::local_preview::Site::new(
                std::path::Path::new(real),
                scripts_for.map(str::to_owned),
            ),
        };
        match site {
            Some(site) => {
                let site = Arc::new(site);
                let preview = if live {
                    threadbear_web::PreviewSite::live(site)
                } else {
                    threadbear_web::PreviewSite::new(site, scripts_for.is_some())
                };
                let (panels, url) = (panels.clone(), preview.page_url());
                let window = window.window_handle();
                // After this frame, as a panel's page is made.
                cx.defer(move |cx| {
                    panels.update(cx, |p, cx| {
                        // Closed since it was asked for: nothing made, nothing let go.
                        if !p.making.contains(&key) {
                            return;
                        }
                        let earlier: Vec<String> = p
                            .pages
                            .iter()
                            .map(|k| k.key.clone())
                            .filter(|k| earlier_preview(&key, k))
                            .collect();
                        for gone in earlier {
                            p.forget(&gone);
                        }
                        p.make(key, url, PanelKind::Preview(preview), parent, window, cx)
                    })
                });
            }
            None => {
                panels.update(cx, |p, cx| {
                    p.making.remove(&key);
                    p.failed.insert(key, "its folder couldn't be read".into());
                    cx.notify();
                });
            }
        }
    }
    div().size_full().into_any_element()
}

// ---------------------------------------------------------------- drawing

/// What Open in browser opens, and its button's tip.
#[derive(Clone)]
struct Opener {
    url: String,
    tip: String,
}

/// A panel's web section for a pane that hosts it. None for a panel that
/// isn't a page.
/// `pinned`: drawn in a pinned copy of the panel (pinned_panels.rs), with a
/// page of its own.
pub(crate) fn section(
    app: &Threadbear,
    thread: &ThreadSummary,
    panel_id: &str,
    pinned: bool,
    window: &mut Window,
    cx: &mut App,
) -> Option<AnyElement> {
    let panel = thread
        .panels()
        .into_iter()
        .find(|p| p.id == panel_id && p.kind == "url")?;
    let panels = panels(cx)?;
    let main = window.window_handle() == app.main_window;
    let body = match &panel.convex {
        Some(configured) => convex_view(
            &panels, thread, &panel, configured, main, pinned, window, cx,
        ),
        None => page_view(&panels, &panel, main, pinned, window, cx),
    };
    let id = if pinned {
        format!("web-panel-pin-{}-{panel_id}", thread.id)
    } else {
        format!("web-panel-{panel_id}")
    };
    Some(
        div()
            .id(SharedString::from(id))
            .size_full()
            .child(body)
            .into_any_element(),
    )
}

// This page is a first-party local Runner dialog. It has no external opener and
// its pool key contains only the desktop's request number.
pub(crate) fn owner_memory(
    key: &str,
    address: &str,
    window: &mut Window,
    cx: &mut App,
) -> AnyElement {
    let Some(panels) = panels(cx) else {
        return note("This page needs Threadbear’s web runtime.", cx);
    };
    if panels.read(cx).failed.contains_key(key) {
        return note("Could not open this conversation’s memory.", cx);
    }
    match running(key, "this panel's page", true, None, window, cx) {
        Ok(parent) => slot(
            Slot {
                panels: &panels,
                key,
                url: address,
                parent,
                window: window.window_handle(),
                open: None,
            },
            || PanelKind::Patch,
            cx,
        ),
        Err(instead) => instead,
    }
}

pub(crate) fn focus_owner_memory(key: &str, window: &Window, cx: &App) -> bool {
    let Some(page) = panels(cx).and_then(|panels| panels.read(cx).page(key).cloned()) else {
        return false;
    };
    if page.hidden() || page.loading() || page.loads() == 0 {
        return false;
    }
    if !page.has_keyboard() {
        // SAFETY: This window’s content view is live on the main thread.
        let holder = unsafe {
            threadbear_web::keyboard_holder(native_view(window).unwrap_or(std::ptr::null_mut()))
        };
        use threadbear_web::KeyboardHolder;
        if matches!(holder, KeyboardHolder::App | KeyboardHolder::Window) {
            let _ = page.try_native_focus();
            page.focus();
        }
    }
    page.has_keyboard()
}

pub(crate) fn owner_memory_has_keyboard(key: &str, cx: &App) -> bool {
    panels(cx)
        .and_then(|panels| panels.read(cx).page(key).cloned())
        .is_some_and(|page| page.has_keyboard())
}

pub(crate) fn forget_owner_memory(key: &str, cx: &mut App) {
    if let Some(panels) = panels(cx) {
        panels.update(cx, |panels, _| panels.forget(key));
    }
}

/// What a patch's url panel can be: a web page, or one of the app's own
/// data: pages (the mock runner's stand-ins). A file or any other scheme
/// isn't loaded in a panel, which keeps its sign-ins: it opens elsewhere.
fn loads_in_panel(url: &str) -> bool {
    threadbear_web::site(url).is_some() || url.starts_with("data:")
}

fn page_view(
    panels: &Entity<WebPanels>,
    panel: &Panel,
    main: bool,
    pinned: bool,
    window: &mut Window,
    cx: &mut App,
) -> AnyElement {
    let Some(url) = panel.url.clone().filter(|u| !u.trim().is_empty()) else {
        return note("This panel has no page to show.", cx);
    };
    let key = page_key(url.clone(), pinned);
    public_page(panels, &key, &url, main, window, cx)
}

pub(crate) fn browser_tabs(thread: &str, cx: &App) -> Vec<BrowserTab> {
    panels(cx)
        .and_then(|p| p.read(cx).browser_tabs.tabs.get(thread).cloned())
        .unwrap_or_default()
}

/// The durable Browser-tab records, read once for a thread at its first
/// Browser draw. The records are only metadata (`tab_lifetime`).
pub(crate) fn browser_lifetime_load() -> Vec<tab_lifetime::ThreadTabs> {
    tab_lifetime::load()
}

/// Restore one thread's saved tabs into the existing registry. Nothing is
/// drawn and no page is made here: `BrowserTabs::add` only allocates fresh
/// ids, and the selected one starts Chromium when the pane next draws it.
#[cfg(not(target_os = "macos"))]
pub(crate) fn restore_browser_lifetime(
    record: &tab_lifetime::ThreadTabs,
    profile_available: impl Fn(&str) -> bool,
    cx: &mut App,
) -> tab_lifetime::RestoredThread {
    panels(cx)
        .map(|p| {
            p.update(cx, |p, _| {
                p.browser_tabs
                    .restore_lifetime_with(record, profile_available)
            })
        })
        .unwrap_or_default()
}

/// Restore a thread's named tabs against the current named controller and
/// attach a fresh binding generation to each one. Missing/foreign/corrupt
/// named references drop that saved tab; they are never opened as default.
#[cfg(target_os = "macos")]
pub(crate) fn restore_browser_lifetime_named(
    record: &tab_lifetime::ThreadTabs,
    cx: &mut App,
) -> tab_lifetime::RestoredThread {
    let Some(root) = named_profile_root(cx) else {
        return tab_lifetime::RestoredThread::default();
    };
    let Some(panels) = panels(cx) else {
        return tab_lifetime::RestoredThread::default();
    };
    panels.update(cx, |p, _| {
        let _ = p.named_profiles.ensure_named(&root);
        let owner = OwnerId::parse(&record.thread).ok();
        let available: HashSet<String> = owner
            .as_ref()
            .and_then(|owner| p.named_profiles.list(owner).ok())
            .map(|entries| {
                entries
                    .into_iter()
                    .map(|entry| entry.id().as_str().to_owned())
                    .collect()
            })
            .unwrap_or_default();
        let mut restored = p
            .browser_tabs
            .restore_lifetime_with(record, |profile| available.contains(profile));
        let ids = restored.ids.clone();
        let profiles = restored.profiles.clone();
        let mut invalid = HashSet::new();
        if let Some(owner) = owner {
            for (id, saved) in ids.iter().zip(profiles.iter()) {
                let binding = match saved.as_deref() {
                    Some(saved) => p.named_profiles.restore_reference(&owner, saved),
                    None => {
                        let agent_ephemeral = p
                            .browser_tabs
                            .get(&record.thread, id)
                            .is_some_and(|tab| tab.agent_ephemeral);
                        if agent_ephemeral {
                            continue;
                        }
                        p.named_profiles.human_default_reference(&owner)
                    }
                };
                match binding {
                    Ok(binding) => {
                        let Some(tab) = p
                            .browser_tabs
                            .tabs
                            .get_mut(&record.thread)
                            .and_then(|tabs| tabs.iter_mut().find(|tab| &tab.id == id))
                        else {
                            invalid.insert(id.clone());
                            continue;
                        };
                        if saved.is_some() {
                            tab.profile = Some(binding.profile().clone());
                        }
                        tab.binding = Some(binding);
                    }
                    Err(_) => {
                        invalid.insert(id.clone());
                    }
                }
            }
        } else {
            for id in &ids {
                if p.browser_tabs
                    .get(&record.thread, id)
                    .is_some_and(|tab| !tab.agent_ephemeral)
                {
                    invalid.insert(id.clone());
                }
            }
        }
        if !invalid.is_empty() {
            if let Some(tabs) = p.browser_tabs.tabs.get_mut(&record.thread) {
                tabs.retain(|tab| !invalid.contains(&tab.id));
            }
            let keep: Vec<usize> = ids
                .iter()
                .enumerate()
                .filter(|(_, id)| !invalid.contains(*id))
                .map(|(index, _)| index)
                .collect();
            restored.ids = keep.iter().map(|index| ids[*index].clone()).collect();
            restored.profiles = keep.iter().map(|index| profiles[*index].clone()).collect();
            restored.pinned.retain(|id| !invalid.contains(id));
            restored.skipped = restored.skipped.saturating_add(invalid.len());
            if restored
                .selected
                .as_ref()
                .is_some_and(|id| invalid.contains(id))
            {
                restored.selected = restored.ids.first().cloned();
            }
            match &restored.selected {
                Some(selected) => {
                    p.browser_tabs
                        .selected
                        .insert(record.thread.clone(), selected.clone());
                }
                None => {
                    p.browser_tabs.selected.remove(&record.thread);
                }
            }
        }
        restored
    })
}

/// The address to save for one live tab: the page's last completed address,
/// or the URL the pane last loaded. A restored tab that hasn't been chosen
/// has neither, so its saved address stays as it was.
pub(crate) fn browser_lifetime_url(thread: &str, id: &str, cx: &App) -> Option<String> {
    let panels = panels(cx)?;
    let panels = panels.read(cx);
    panels.browser_tabs.get(thread, id)?;
    let key = browser_key(thread, id);
    if let Some(page) = panels.page(&key) {
        if !page.loading() {
            let address = page.address();
            if !address.is_empty() {
                return Some(address);
            }
        }
    }
    panels.browser_urls.get(&key).cloned()
}

pub(crate) fn browser_selected(thread: &str, cx: &App) -> Option<String> {
    panels(cx)?
        .read(cx)
        .browser_tabs
        .selected
        .get(thread)
        .cloned()
}

pub(crate) fn browser_select(thread: &str, id: &str, cx: &mut App) {
    if let Some(panels) = panels(cx) {
        panels.update(cx, |p, cx| {
            if p.browser_tabs.get(thread, id).is_some() {
                let previous = p.browser_tabs.selected.get(thread).cloned();
                if previous.as_deref() != Some(id) {
                    if let Some(previous) = previous {
                        #[cfg(target_os = "macos")]
                        if let Some(page) = p.page(&browser_key(thread, &previous)).cloned() {
                            page.dismiss_permission();
                            page.dismiss_auth();
                        }
                        #[cfg(target_os = "macos")]
                        p.auth_forms.remove(&browser_key(thread, &previous));
                        p.close_inspector_tab(thread, &previous);
                    }
                }
                p.browser_tabs
                    .selected
                    .insert(thread.to_owned(), id.to_owned());
                cx.notify();
            }
        });
    }
}

pub(crate) fn browser_at_capacity(cx: &App) -> bool {
    panels(cx).is_some_and(|p| p.read(cx).browser_tabs.at_capacity())
}

pub(crate) fn browser_add(thread: &str, url: &str, cx: &mut App) -> Option<BrowserTab> {
    browser_add_mode(thread, url, false, cx)
}

pub(crate) fn browser_add_mode(
    thread: &str,
    url: &str,
    isolated: bool,
    cx: &mut App,
) -> Option<BrowserTab> {
    browser_add_mode_origin(thread, url, isolated, false, cx)
}

pub(crate) fn browser_add_agent_mode(
    thread: &str,
    url: &str,
    isolated: bool,
    cx: &mut App,
) -> Option<BrowserTab> {
    browser_add_mode_origin(thread, url, isolated, true, cx)
}

pub(crate) fn browser_add_mode_origin(
    thread: &str,
    url: &str,
    isolated: bool,
    agent_ephemeral: bool,
    cx: &mut App,
) -> Option<BrowserTab> {
    panels(cx)?.update(cx, |p, cx| {
        #[cfg(target_os = "macos")]
        let human_default = if !isolated && !agent_ephemeral {
            let owner = OwnerId::parse(thread).ok()?;
            Some(p.named_profiles.human_default_reference(&owner).ok()?)
        } else {
            None
        };
        let mut tab = p.browser_tabs.add(thread, url)?;
        {
            let stored = p.browser_tabs.tabs.get_mut(thread)?.last_mut()?;
            stored.agent_ephemeral = agent_ephemeral;
            tab.agent_ephemeral = agent_ephemeral;
            if isolated {
                stored.isolated = true;
                tab.isolated = true;
            }
            #[cfg(target_os = "macos")]
            if let Some(binding) = human_default {
                stored.binding = Some(binding.clone());
                tab.binding = Some(binding);
            }
        }
        cx.notify();
        Some(tab)
    })
}

#[cfg(target_os = "macos")]
fn named_profile_root(cx: &App) -> Option<PathBuf> {
    web_runtime::runtime(cx).and_then(|runtime| {
        runtime
            .read(cx)
            .layout
            .as_ref()
            .map(|layout| layout.profile())
    })
}

/// Whether a live Browser tab (including a restored tab whose page hasn't
/// started yet) is still bound to this profile. Its lease may not exist yet,
/// so the catalog alone cannot see it.
#[cfg(target_os = "macos")]
fn live_tab_uses_profile(profile: &str, cx: &App) -> bool {
    panels(cx).is_some_and(|panels| {
        panels
            .read(cx)
            .browser_tabs
            .tabs
            .values()
            .flatten()
            .any(|tab| {
                tab.profile_id()
                    .is_some_and(|bound| bound.as_str() == profile)
            })
    })
}

/// Whether a durable Browser tab record still names this profile. Saved tabs
/// are references too: removing a profile they name would drop those tabs on
/// the next restore, so confirmed cleanup waits until they are reopened and
/// closed (which clears their record) or that thread's tabs are closed.
#[cfg(target_os = "macos")]
fn saved_tab_uses_profile(records: &[tab_lifetime::ThreadTabs], profile: &str) -> bool {
    records.iter().any(|record| {
        record
            .tabs
            .iter()
            .any(|tab| tab.profile.as_deref() == Some(profile))
    })
}

/// One named profile as the Profiles menu presents it. The id is opaque and
/// the label is already bounded; no path, storage name or data is included.
#[derive(Clone, Debug, Default)]
pub(crate) struct NamedProfileChoice {
    pub(crate) id: String,
    pub(crate) label: String,
    pub(crate) is_default: bool,
    pub(crate) can_remove: bool,
}

/// The Profiles menu's named entries and whether this conversation has any
/// persisted default, including one that can no longer be verified.
#[derive(Clone, Debug, Default)]
pub(crate) struct NamedProfileMenu {
    pub(crate) profiles: Vec<NamedProfileChoice>,
    pub(crate) has_default: bool,
}

#[cfg(target_os = "macos")]
fn named_action_error(error: named_profiles::NamedProfileError, fallback: &str) -> String {
    match error {
        named_profiles::NamedProfileError::InvalidLabel(_) => {
            "Use a short Browser profile name.".to_owned()
        }
        named_profiles::NamedProfileError::NotOwner => {
            "That profile belongs to another conversation.".to_owned()
        }
        named_profiles::NamedProfileError::NotPermitted => {
            "That isn't a named Browser profile.".to_owned()
        }
        named_profiles::NamedProfileError::UnknownProfile => {
            "That named Browser profile isn't available.".to_owned()
        }
        named_profiles::NamedProfileError::Referenced => {
            "That profile is still in use. Close its tabs and stop using it for new tabs first."
                .to_owned()
        }
        named_profiles::NamedProfileError::NoSelection => {
            "No Browser profile is set for new tabs.".to_owned()
        }
        _ => fallback.to_owned(),
    }
}

/// The Profiles menu's named entries and default state. Reading this never
/// selects a tab, rebinds one or draws a page.
pub(crate) fn named_profile_menu(thread: &str, cx: &mut App) -> Result<NamedProfileMenu, String> {
    #[cfg(target_os = "macos")]
    {
        let owner =
            OwnerId::parse(thread).map_err(|_| "The conversation is unavailable.".to_owned())?;
        let root =
            named_profile_root(cx).ok_or_else(|| "The web runtime is unavailable.".to_owned())?;
        let panels = panels(cx).ok_or_else(|| "The web runtime is unavailable.".to_owned())?;
        panels
            .update(cx, |p, _| p.named_profiles.ensure_named(&root))
            .map_err(|_| "Named Browser profiles are unavailable.".to_owned())?;
        let panels = panels.read(cx);
        let profiles = panels
            .named_profiles
            .list(&owner)
            .map_err(|_| "Named Browser profiles are unavailable.".to_owned())?;
        let selected = panels
            .named_profiles
            .selected(&owner)
            .map(|binding| binding.profile().clone());
        let saved_tabs = tab_lifetime::load();
        Ok(NamedProfileMenu {
            has_default: panels.named_profiles.has_default(&owner),
            profiles: profiles
                .into_iter()
                .map(|entry| NamedProfileChoice {
                    id: entry.id().as_str().to_owned(),
                    label: entry.label().as_str().to_owned(),
                    is_default: selected.as_ref() == Some(entry.id()),
                    can_remove: !live_tab_uses_profile(entry.id().as_str(), cx)
                        && !saved_tab_uses_profile(&saved_tabs, entry.id().as_str())
                        && panels
                            .named_profiles
                            .removal_allowed(&owner, entry.id())
                            .is_ok(),
                })
                .collect(),
        })
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (thread, cx);
        Err("Named Browser profiles are unavailable on this platform.".to_owned())
    }
}

/// The label of an already-bound tab, from the live catalog.
pub(crate) fn browser_profile_label(thread: &str, tab: &BrowserTab, cx: &App) -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        let profile = tab.profile_id()?;
        let owner = OwnerId::parse(thread).ok()?;
        panels(cx)?
            .read(cx)
            .named_profiles
            .list(&owner)
            .ok()?
            .into_iter()
            .find(|entry| entry.id() == profile)
            .map(|entry| entry.label().as_str().to_owned())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (thread, tab, cx);
        None
    }
}

/// Read the named profiles this conversation may use, as `(id, label)`.
/// This never selects a tab or draws a page.
pub(crate) fn named_profile_list(
    thread: &str,
    cx: &mut App,
) -> Result<Vec<(String, String)>, String> {
    #[cfg(target_os = "macos")]
    {
        let owner =
            OwnerId::parse(thread).map_err(|_| "The conversation is unavailable.".to_owned())?;
        let root =
            named_profile_root(cx).ok_or_else(|| "The web runtime is unavailable.".to_owned())?;
        let panels = panels(cx).ok_or_else(|| "The web runtime is unavailable.".to_owned())?;
        panels
            .update(cx, |p, _| p.named_profiles.ensure_named(&root))
            .map_err(|_| "Named Browser profiles are unavailable.".to_owned())?;
        let profiles = panels
            .read(cx)
            .named_profiles
            .list(&owner)
            .map_err(|_| "Named Browser profiles are unavailable.".to_owned())?;
        Ok(profiles
            .into_iter()
            .map(|entry| {
                (
                    entry.id().as_str().to_owned(),
                    entry.label().as_str().to_owned(),
                )
            })
            .collect())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (thread, cx);
        Err("Named Browser profiles are unavailable on this platform.".to_owned())
    }
}

/// Create one conversation-scoped named profile. The id is minted by the app;
/// only the bounded label crosses this boundary.
pub(crate) fn create_named_profile(
    thread: &str,
    label: &str,
    cx: &mut App,
) -> Result<(String, String), String> {
    #[cfg(target_os = "macos")]
    {
        let owner =
            OwnerId::parse(thread).map_err(|_| "The conversation is unavailable.".to_owned())?;
        let root =
            named_profile_root(cx).ok_or_else(|| "The web runtime is unavailable.".to_owned())?;
        let panels = panels(cx).ok_or_else(|| "The web runtime is unavailable.".to_owned())?;
        panels
            .update(cx, |p, _| p.named_profiles.ensure_named(&root))
            .map_err(|_| "Named Browser profiles are unavailable.".to_owned())?;
        panels
            .update(cx, |p, _| p.named_profiles.create_label(&owner, label))
            .map(|entry| {
                (
                    entry.id().as_str().to_owned(),
                    entry.label().as_str().to_owned(),
                )
            })
            .map_err(|error| match error {
                named_profiles::NamedProfileError::InvalidLabel(_) => {
                    "Use a short Browser profile name.".to_owned()
                }
                _ => "The Browser profile couldn't be created.".to_owned(),
            })
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (thread, label, cx);
        Err("Named Browser profiles are unavailable on this platform.".to_owned())
    }
}

/// Whether this conversation may open that exact named id. Called before the
/// Chromium engine starts so a corrupt named file fails only named requests.
pub(crate) fn named_profile_validate(
    thread: &str,
    profile: &str,
    cx: &mut App,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let owner =
            OwnerId::parse(thread).map_err(|_| "The conversation is unavailable.".to_owned())?;
        let profile = ProfileId::parse(profile)
            .map_err(|_| "That named Browser profile isn't available.".to_owned())?;
        let root =
            named_profile_root(cx).ok_or_else(|| "The web runtime is unavailable.".to_owned())?;
        let panels = panels(cx).ok_or_else(|| "The web runtime is unavailable.".to_owned())?;
        panels
            .update(cx, |p, _| p.named_profiles.ensure_named(&root))
            .map_err(|_| "Named Browser profiles are unavailable.".to_owned())?;
        panels
            .read(cx)
            .named_profiles
            .list(&owner)
            .map_err(|_| "Named Browser profiles are unavailable.".to_owned())?
            .iter()
            .find(|entry| entry.id() == &profile)
            .map(|_| ())
            .ok_or_else(|| "That named Browser profile isn't available.".to_owned())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (thread, profile, cx);
        Err("Named Browser profiles are unavailable on this platform.".to_owned())
    }
}

/// Makes one named profile this conversation's explicit default for newly
/// created tabs. The selection file is written before the in-memory default
/// changes, and no open tab is rebound.
pub(crate) fn set_default_named_profile(
    thread: &str,
    profile: &str,
    cx: &mut App,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let owner =
            OwnerId::parse(thread).map_err(|_| "The conversation is unavailable.".to_owned())?;
        let profile = ProfileId::parse(profile)
            .map_err(|_| "That named Browser profile isn't available.".to_owned())?;
        let root =
            named_profile_root(cx).ok_or_else(|| "The web runtime is unavailable.".to_owned())?;
        let panels = panels(cx).ok_or_else(|| "The web runtime is unavailable.".to_owned())?;
        panels
            .update(cx, |p, _| p.named_profiles.ensure_named(&root))
            .map_err(|_| "Named Browser profiles are unavailable.".to_owned())?;
        panels
            .update(cx, |p, _| p.named_profiles.set_default(&owner, &profile))
            .map(|_| ())
            .map_err(|error| {
                named_action_error(error, "The Browser profile couldn't be used for new tabs.")
            })
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (thread, profile, cx);
        Err("Named Browser profiles are unavailable on this platform.".to_owned())
    }
}

/// Stops using a named profile for newly created tabs. Existing tabs keep the
/// profile they opened with.
pub(crate) fn clear_default_named_profile(thread: &str, cx: &mut App) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let owner =
            OwnerId::parse(thread).map_err(|_| "The conversation is unavailable.".to_owned())?;
        let root =
            named_profile_root(cx).ok_or_else(|| "The web runtime is unavailable.".to_owned())?;
        let panels = panels(cx).ok_or_else(|| "The web runtime is unavailable.".to_owned())?;
        panels
            .update(cx, |p, _| p.named_profiles.ensure_named(&root))
            .map_err(|_| "Named Browser profiles are unavailable.".to_owned())?;
        panels
            .update(cx, |p, _| p.named_profiles.clear_default(&owner))
            .map_err(|error| {
                named_action_error(error, "The Browser profile default couldn't be cleared.")
            })
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (thread, cx);
        Err("Named Browser profiles are unavailable on this platform.".to_owned())
    }
}

/// Renames one named profile owned by this conversation. The id and site data
/// stay; only the bounded label and the metadata file change.
pub(crate) fn rename_named_profile(
    thread: &str,
    profile: &str,
    label: &str,
    cx: &mut App,
) -> Result<(String, String), String> {
    #[cfg(target_os = "macos")]
    {
        let owner =
            OwnerId::parse(thread).map_err(|_| "The conversation is unavailable.".to_owned())?;
        let profile = ProfileId::parse(profile)
            .map_err(|_| "That named Browser profile isn't available.".to_owned())?;
        let root =
            named_profile_root(cx).ok_or_else(|| "The web runtime is unavailable.".to_owned())?;
        let panels = panels(cx).ok_or_else(|| "The web runtime is unavailable.".to_owned())?;
        panels
            .update(cx, |p, _| p.named_profiles.ensure_named(&root))
            .map_err(|_| "Named Browser profiles are unavailable.".to_owned())?;
        panels
            .update(cx, |p, _| p.named_profiles.rename(&owner, &profile, label))
            .map(|entry| {
                (
                    entry.id().as_str().to_owned(),
                    entry.label().as_str().to_owned(),
                )
            })
            .map_err(|error| named_action_error(error, "The Browser profile couldn't be renamed."))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (thread, profile, label, cx);
        Err("Named Browser profiles are unavailable on this platform.".to_owned())
    }
}

/// Confirms one unreferenced named profile's metadata-only removal. The site
/// data directory is kept; a refusal names why nothing changed.
pub(crate) fn remove_named_profile(
    thread: &str,
    profile: &str,
    cx: &mut App,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let owner =
            OwnerId::parse(thread).map_err(|_| "The conversation is unavailable.".to_owned())?;
        let profile = ProfileId::parse(profile)
            .map_err(|_| "That named Browser profile isn't available.".to_owned())?;
        if live_tab_uses_profile(profile.as_str(), cx) {
            return Err(
                "That profile is still open in a Browser tab. Close its tabs first.".to_owned(),
            );
        }
        if saved_tab_uses_profile(&tab_lifetime::load(), profile.as_str()) {
            return Err(
                "That profile is still referenced by a saved Browser tab. Open and close that tab first."
                    .to_owned(),
            );
        }
        let root =
            named_profile_root(cx).ok_or_else(|| "The web runtime is unavailable.".to_owned())?;
        let panels = panels(cx).ok_or_else(|| "The web runtime is unavailable.".to_owned())?;
        panels
            .update(cx, |p, _| p.named_profiles.ensure_named(&root))
            .map_err(|_| "Named Browser profiles are unavailable.".to_owned())?;
        panels
            .update(cx, |p, _| p.named_profiles.remove(&owner, &profile))
            .map_err(|error| named_action_error(error, "The Browser profile couldn't be removed."))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (thread, profile, cx);
        Err("Named Browser profiles are unavailable on this platform.".to_owned())
    }
}

/// The binding a newly created tab should use. `Ok(None)` means the
/// conversation never chose a default. A saved default that can no longer be
/// verified is an error, never a silent normal-context tab.
#[cfg(target_os = "macos")]
pub(crate) fn default_browser_binding(
    thread: &str,
    cx: &mut App,
) -> Result<Option<named_profiles::NamedBinding>, String> {
    let owner =
        OwnerId::parse(thread).map_err(|_| "The conversation is unavailable.".to_owned())?;
    let root =
        named_profile_root(cx).ok_or_else(|| "The web runtime is unavailable.".to_owned())?;
    let panels = panels(cx).ok_or_else(|| "The web runtime is unavailable.".to_owned())?;
    let loaded = panels
        .update(cx, |p, _| p.named_profiles.ensure_named(&root))
        .map_err(|_| "Named Browser profiles are unavailable.".to_owned());
    let panels = panels.read(cx);
    match loaded {
        Ok(()) => panels.named_profiles.default_for(&owner).map_err(|error| {
            named_action_error(error, "The default Browser profile isn't available.")
        }),
        Err(_) => {
            if panels.named_profiles.has_default(&owner) {
                Err(
                    "The default Browser profile isn't available. Use Normal tab from Profiles."
                        .to_owned(),
                )
            } else {
                Ok(None)
            }
        }
    }
}

/// Create a new empty Browser tab bound to a named profile, without making a
/// page yet. The pane draws it and opens its address bar.
pub(crate) fn add_named_browser_tab(
    thread: &str,
    profile: &str,
    cx: &mut App,
) -> Result<BrowserTab, &'static str> {
    #[cfg(target_os = "macos")]
    {
        let owner = OwnerId::parse(thread).map_err(|_| "The conversation is unavailable.")?;
        let profile =
            ProfileId::parse(profile).map_err(|_| "That named Browser profile isn't available.")?;
        let Some(panels) = panels(cx) else {
            return Err("The web runtime is unavailable.");
        };
        let binding = panels
            .update(cx, |p, _| {
                p.named_profiles.restore_reference(&owner, profile.as_str())
            })
            .map_err(|_| "That named Browser profile isn't available.")?;
        browser_add_named(thread, "", binding, cx).ok_or("Could not allocate a Browser tab.")
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (thread, profile, cx);
        Err("Named Browser profiles are unavailable on this platform.")
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn browser_add_named(
    thread: &str,
    url: &str,
    binding: named_profiles::NamedBinding,
    cx: &mut App,
) -> Option<BrowserTab> {
    panels(cx)?.update(cx, |p, cx| {
        let tab = p.browser_tabs.add_named(thread, url, binding)?;
        cx.notify();
        Some(tab)
    })
}

/// The exact selected Browser page and committed-load witness for a clone
/// menu. This reuses `browser_inspector::Request` for the selection, readiness,
/// web-address and Browser-page checks, then records the page and document
/// identifiers, load counter and address that the final callback must see.
#[cfg(target_os = "macos")]
pub(crate) fn browser_clone_witness(thread: &str, cx: &App) -> Option<BrowserCloneWitness> {
    let source = browser_selected(thread, cx)?;
    let panels = panels(cx)?;
    let p = panels.read(cx);
    let (request, page) = p.inspector_request(thread, &source);
    browser_inspector::route(request).ok()?;
    let page = page?;
    let address = page.address();
    if !profile_clone::safe_web_address(&address) {
        return None;
    }
    let tab = p.browser_tabs.get(thread, &source)?;
    if tab.control.mutating() {
        return None;
    }
    Some(BrowserCloneWitness {
        thread: thread.to_owned(),
        tab: source,
        profile: tab.profile_id().map(|profile| profile.as_str().to_owned()),
        page: page.file_page_id()?.get(),
        document: page.file_document_id()?.get(),
        loads: page.loads(),
        address,
    })
}

/// The exact selected tab, page, document, frame, load, address, control
/// generation and exclusive profile binding for a person's site-data reset.
/// Every value is read from the app's current state; the dialog and the
/// command recheck this witness rather than trusting the click.
#[cfg(target_os = "macos")]
pub(crate) fn site_data_plan_for(
    thread: &str,
    id: &str,
    cx: &App,
) -> Result<site_data::Plan, site_data::Refusal> {
    use site_data::Refusal;
    let panels = panels(cx).ok_or(Refusal::RuntimeUnavailable)?;
    let p = panels.read(cx);
    let (request, page) = p.inspector_request(thread, id);
    browser_inspector::route(request).map_err(site_data_inspector_refusal)?;
    let page = page.ok_or(Refusal::NotReady)?;
    let tab = p.browser_tabs.get(thread, id).ok_or(Refusal::NoSuchTab)?;
    if tab.control.closed.get() {
        return Err(Refusal::Closed);
    }
    if page.loading() {
        return Err(Refusal::NotReady);
    }
    if tab.control.active() || tab.control.mutating() {
        return Err(Refusal::AgentBusy);
    }
    if tab.control.inspected.get() {
        return Err(Refusal::InspectorOpen);
    }
    let lease = page.profile_lease().ok_or(Refusal::SharedProfile)?;
    match tab.profile_id() {
        Some(bound) if bound == lease.profile() => {}
        Some(_) => return Err(Refusal::Changed),
        None if tab.isolated => {}
        None => return Err(Refusal::Changed),
    }
    let host = p.named_profiles.host().ok_or(Refusal::RuntimeUnavailable)?;
    if !host.exclusive_binding(lease) {
        return Err(Refusal::NotExclusive);
    }
    let profile = host.profile(lease.profile()).ok_or(Refusal::NotExclusive)?;
    let address = page.address();
    let origin = Origin::from_url(&address).map_err(|_| Refusal::NotWeb)?;
    let page_id = page.file_page_id().ok_or(Refusal::NotReady)?.get();
    let document = page.file_document_id().ok_or(Refusal::NotReady)?.get();
    let frame = page.main_frame_id().ok_or(Refusal::NotReady)?;
    let loads = page.loads();
    let epoch = tab.control.generation.get();
    let clear = host
        .site_data_plan(lease, &origin, SiteDataType::AllSiteData)
        .map_err(site_data_data_refusal)?;
    let witness = SiteDataClearWitness::new(clear, page_id, document, frame, loads, address, epoch);
    Ok(site_data::Plan {
        thread: thread.to_owned(),
        tab: id.to_owned(),
        profile_label: profile.label().as_str().to_owned(),
        page: page.clone(),
        witness,
    })
}

/// The button's view: the same exact plan, but disabled while this tab's one
/// confirmation or command is already in flight.
#[cfg(target_os = "macos")]
pub(crate) fn site_data_button_plan(
    thread: &str,
    tab: &str,
    cx: &App,
) -> Result<site_data::Plan, site_data::Refusal> {
    let plan = site_data_plan_for(thread, tab, cx)?;
    if panels(cx).is_some_and(|panels| panels.read(cx).site_data_busy(thread, tab)) {
        return Err(site_data::Refusal::Busy);
    }
    Ok(plan)
}

#[cfg(target_os = "macos")]
pub(crate) fn begin_site_data(thread: &str, tab: &str, cx: &mut App) -> Option<u64> {
    panels(cx)?.update(cx, |panels, _| panels.begin_site_data(thread, tab))
}

#[cfg(target_os = "macos")]
pub(crate) fn mark_site_data_sending(thread: &str, tab: &str, token: u64, cx: &mut App) -> bool {
    panels(cx).is_some_and(|panels| {
        panels.update(cx, |panels, _| {
            panels.mark_site_data_sending(thread, tab, token)
        })
    })
}

#[cfg(target_os = "macos")]
pub(crate) fn end_site_data(thread: &str, tab: &str, token: u64, cx: &mut App) {
    if let Some(panels) = panels(cx) {
        panels.update(cx, |panels, _| panels.end_site_data(thread, tab, token));
    }
}

/// Release a dialog's claim when it closes without a send. A dialog that
/// started a send keeps the claim until the async command ends it.
#[cfg(target_os = "macos")]
pub(crate) fn end_site_data_if_idle(thread: &str, tab: &str, token: u64, cx: &mut App) {
    if let Some(panels) = panels(cx) {
        panels.update(cx, |panels, _| {
            if !panels.site_data_sending(thread, tab, token) {
                panels.end_site_data(thread, tab, token);
            }
        });
    }
}

#[cfg(target_os = "macos")]
fn site_data_inspector_refusal(refusal: browser_inspector::Refusal) -> site_data::Refusal {
    use browser_inspector::Refusal as Inspector;
    use site_data::Refusal;
    match refusal {
        Inspector::RuntimeUnavailable => Refusal::RuntimeUnavailable,
        Inspector::NoSuchTab => Refusal::NoSuchTab,
        Inspector::NotSelected => Refusal::NotSelected,
        Inspector::Closed => Refusal::Closed,
        Inspector::NotReady => Refusal::NotReady,
        Inspector::NotWeb => Refusal::NotWeb,
        Inspector::NotBrowserPage => Refusal::NotBrowserPage,
        Inspector::AgentChanging => Refusal::AgentBusy,
    }
}

#[cfg(target_os = "macos")]
fn site_data_data_refusal(refusal: DataRefusal) -> site_data::Refusal {
    use site_data::Refusal;
    match refusal {
        DataRefusal::SharedProfile => Refusal::NotExclusive,
        DataRefusal::MissingLease | DataRefusal::StaleLease => Refusal::Changed,
        DataRefusal::NotClearable => Refusal::NotClearable,
        DataRefusal::UnknownProfile
        | DataRefusal::WrongProfile
        | DataRefusal::WrongOrigin
        | DataRefusal::WrongPrincipal
        | DataRefusal::NotGranted
        | DataRefusal::PersonOnly => Refusal::NotExclusive,
    }
}

/// Clone one live Browser tab into a different named profile.
///
/// Only the source page's committed web address is carried over. The source
/// tab, its DOM, cookies, local storage, history and the conversation draft
/// are untouched; the destination gets a fresh page through the existing
/// named `PreparedPage` initializer. The witness captured at menu creation is
/// checked against the actual selection, page, document, load counter and
/// address here, before a tab is allocated.
#[cfg(target_os = "macos")]
pub(crate) fn clone_browser_tab_to_profile(
    thread: &str,
    witness: &BrowserCloneWitness,
    profile: &str,
    cx: &mut App,
) -> Result<BrowserTab, String> {
    let owner =
        OwnerId::parse(thread).map_err(|_| "The conversation is unavailable.".to_owned())?;
    let target_id = ProfileId::parse(profile)
        .map_err(|_| "That named Browser profile isn't available.".to_owned())?;
    let root =
        named_profile_root(cx).ok_or_else(|| "The web runtime is unavailable.".to_owned())?;
    let Some(panels) = panels(cx) else {
        return Err("The web runtime is unavailable.".to_owned());
    };

    let selected = browser_selected(thread, cx).as_deref() == Some(witness.tab.as_str());
    let (
        closed,
        source_profile,
        page,
        document,
        loads,
        address,
        loading,
        browser_page,
        at_capacity,
    ) = {
        let p = panels.read(cx);
        let (request, page) = p.inspector_request(thread, &witness.tab);
        if let Err(refusal) = browser_inspector::route(request) {
            return Err(clone_refusal(refusal).to_string());
        }
        let page = page.ok_or_else(|| profile_clone::CloneRefusal::StaleSource.to_string())?;
        let tab = p
            .browser_tabs
            .get(thread, &witness.tab)
            .ok_or_else(|| profile_clone::CloneRefusal::StaleSource.to_string())?;
        if tab.control.mutating() {
            return Err(profile_clone::CloneRefusal::StaleSource.to_string());
        }
        let page_id = page
            .file_page_id()
            .ok_or_else(|| profile_clone::CloneRefusal::StaleSource.to_string())?;
        let document = page
            .file_document_id()
            .ok_or_else(|| profile_clone::CloneRefusal::StaleSource.to_string())?;
        (
            tab.control.closed.get(),
            tab.profile_id().cloned(),
            page_id.get(),
            document.get(),
            page.loads(),
            page.address(),
            page.loading(),
            page.is_browser_page(),
            p.browser_tabs.at_capacity(),
        )
    };

    let binding = panels
        .update(cx, |p, _| {
            p.named_profiles.ensure_named(&root)?;
            p.named_profiles
                .restore_reference(&owner, target_id.as_str())
        })
        .map_err(|error| {
            named_action_error(error, "That named Browser profile isn't available.")
        })?;

    let web = threadbear_web::site(&address).is_some();
    let plan = profile_clone::plan(
        witness,
        profile_clone::LiveSource {
            tab: &witness.tab,
            profile: source_profile.as_ref().map(ProfileId::as_str),
            page,
            document,
            loads,
            address: &address,
            selected,
            web,
            loading,
            browser_page,
            closed,
        },
        profile_clone::Target {
            profile: target_id.as_str(),
            owner: binding.owner().as_str(),
        },
        owner.as_str(),
        at_capacity,
    )
    .map_err(|refusal| refusal.to_string())?;

    let tab = browser_add_named(thread, plan.source_url(), binding, cx)
        .ok_or_else(|| "The Browser tab limit has been reached.".to_owned())?;
    debug_assert_eq!(
        tab.profile_id().map(ProfileId::as_str),
        Some(plan.target_profile())
    );
    Ok(tab)
}

#[cfg(target_os = "macos")]
fn clone_refusal(refusal: browser_inspector::Refusal) -> profile_clone::CloneRefusal {
    match refusal {
        browser_inspector::Refusal::NotSelected => profile_clone::CloneRefusal::SelectionChanged,
        browser_inspector::Refusal::NotReady => profile_clone::CloneRefusal::SourceLoading,
        browser_inspector::Refusal::NotWeb => profile_clone::CloneRefusal::SourceNotWeb,
        browser_inspector::Refusal::NotBrowserPage => profile_clone::CloneRefusal::SourceProtected,
        browser_inspector::Refusal::RuntimeUnavailable
        | browser_inspector::Refusal::NoSuchTab
        | browser_inspector::Refusal::Closed
        | browser_inspector::Refusal::AgentChanging => profile_clone::CloneRefusal::StaleSource,
    }
}

pub(crate) fn browser_forget_thread(thread: &str, cx: &mut App) {
    crate::browser_direct::cancel_thread(thread);
    for tab in browser_tabs(thread, cx) {
        browser_close(thread, &tab.id, cx);
    }
    if let Some(panels) = panels(cx) {
        panels.update(cx, |p, _| {
            p.browser_tabs.tabs.remove(thread);
        });
    }
    // A deleted thread's tabs must not come back on the next launch.
    tab_lifetime::remove_thread(thread);
}

pub(crate) fn browser_close(thread: &str, id: &str, cx: &mut App) {
    // A closed tab loses every download receipt before its page is dropped.
    #[cfg(target_os = "macos")]
    crate::browser_direct::download::forget_tab(thread, id);
    #[cfg(target_os = "macos")]
    let _ = crate::browser_direct::picture_in_picture::close(thread, id, cx);
    let Some(panels) = panels(cx) else { return };
    panels.update(cx, |p, cx| {
        let key = browser_key(thread, id);
        p.close_inspector_tab(thread, id);
        let Some(tabs) = p.browser_tabs.tabs.get_mut(thread) else {
            return;
        };
        tabs.retain(|tab| {
            if tab.id == id {
                tab.control.closed.set(true);
                false
            } else {
                true
            }
        });
        let first = tabs.first().map(|tab| tab.id.clone());
        if p.browser_tabs
            .selected
            .get(thread)
            .is_some_and(|selected| selected == id)
        {
            p.browser_tabs.selected.remove(thread);
            if let Some(first) = first {
                p.browser_tabs.selected.insert(thread.to_owned(), first);
            }
        }
        #[cfg(target_os = "macos")]
        if let Some(page) = p.page(&key) {
            page.dismiss_permission();
            page.dismiss_auth();
        }
        #[cfg(target_os = "macos")]
        p.auth_forms.remove(&key);
        p.forget(&key);
        p.browser_urls.remove(&key);
        cx.notify();
    });
}

pub(crate) fn browser_page(thread: &str, cx: &App) -> Option<Rc<PanelPage>> {
    browser_tab_page(thread, &browser_selected(thread, cx)?, cx)
}

pub(crate) fn browser_tab(thread: &str, id: &str, cx: &App) -> Option<BrowserTab> {
    panels(cx)?.read(cx).browser_tabs.get(thread, id).cloned()
}

pub(crate) fn browser_tab_page(thread: &str, id: &str, cx: &App) -> Option<Rc<PanelPage>> {
    let panels = panels(cx)?;
    panels.read(cx).browser_tabs.get(thread, id)?;
    panels.read(cx).page(&browser_key(thread, id)).cloned()
}

#[cfg(target_os = "macos")]
#[derive(Clone, Debug)]
pub(crate) struct PictureWitness {
    loads: u32,
    address: String,
}

/// The exact page/document the person clicked for. Rechecked after the click's
/// deferred window open, so a commit in between cannot show a different page.
#[cfg(target_os = "macos")]
pub(crate) fn browser_picture_in_picture_witness(
    thread: &str,
    id: &str,
    cx: &App,
) -> Option<PictureWitness> {
    let page = browser_tab_page(thread, id, cx)?;
    Some(PictureWitness {
        loads: page.loads(),
        address: page.address(),
    })
}

#[cfg(target_os = "macos")]
pub(crate) fn browser_picture_in_picture_state(
    thread: &str,
    id: &str,
    cx: &App,
) -> Result<(), crate::browser_direct::picture_in_picture::StartRefusal> {
    use crate::browser_direct::picture_in_picture::StartRefusal;
    let Some(tab) = browser_tab(thread, id, cx) else {
        return Err(StartRefusal::Closed);
    };
    if browser_selected(thread, cx).as_deref() != Some(id) {
        return Err(StartRefusal::NotSelected);
    }
    let Some(page) = browser_tab_page(thread, id, cx) else {
        return Err(StartRefusal::NotReady);
    };
    crate::browser_direct::picture_in_picture::precheck(
        thread,
        id,
        page.as_ref(),
        tab.control.as_ref(),
    )
}

#[cfg(target_os = "macos")]
pub(crate) fn browser_open_picture_in_picture(
    thread: &str,
    id: &str,
    witness: PictureWitness,
    cx: &mut App,
) -> Result<
    crate::browser_direct::picture_in_picture::Status,
    crate::browser_direct::picture_in_picture::StartRefusal,
> {
    use crate::browser_direct::picture_in_picture::StartRefusal;
    let Some(tab) = browser_tab(thread, id, cx) else {
        return Err(StartRefusal::Closed);
    };
    if browser_selected(thread, cx).as_deref() != Some(id) {
        return Err(StartRefusal::NotSelected);
    }
    let Some(page) = browser_tab_page(thread, id, cx) else {
        return Err(StartRefusal::NotReady);
    };
    if page.loads() != witness.loads || page.address() != witness.address {
        return Err(StartRefusal::Changed);
    }
    let title: String = page
        .title()
        .chars()
        .filter(|ch| !ch.is_control())
        .take(180)
        .collect();
    crate::browser_direct::picture_in_picture::open(thread, id, title, page, tab.control, cx)
}

#[cfg(target_os = "macos")]
fn picture_in_picture_json(status: crate::browser_direct::picture_in_picture::Status) -> Value {
    json!({
        "windowId": status.window_id,
        "delivered": status.delivered,
        "skipped": status.skipped,
        "nextDueMs": status.next_due_ms,
        "ended": status.ended.map(|reason| reason.said()),
        "open": status.ended.is_none(),
    })
}

impl browser_inspector::Page for Rc<PanelPage> {
    fn show_dev_tools(&self) -> bool {
        self.as_ref().show_dev_tools()
    }

    fn close_dev_tools(&self) {
        self.as_ref().close_dev_tools();
    }

    fn has_dev_tools(&self) -> bool {
        self.as_ref().has_dev_tools()
    }
}

/// Whether the inspector may open for this exact tab, without opening it. The
/// automation fixture and the menu's disabled state both use this, so neither
/// has to make a window or take focus.
#[cfg(feature = "automation")]
pub(crate) fn browser_inspector_route(
    thread: &str,
    id: &str,
    cx: &App,
) -> Result<(), browser_inspector::Refusal> {
    let panels = panels(cx).ok_or(browser_inspector::Refusal::RuntimeUnavailable)?;
    let panels = panels.read(cx);
    let (request, _) = panels.inspector_request(thread, id);
    browser_inspector::route(request)?;
    if panels
        .browser_tabs
        .get(thread, id)
        .is_some_and(|tab| tab.control.active() || tab.control.mutating())
    {
        return Err(browser_inspector::Refusal::AgentChanging);
    }
    Ok(())
}

/// Whether the selected page's inspector is open. A refusal says why the menu
/// is disabled; the page itself is never made or focused here. Reading CEF's
/// open state also releases a page whose inspector the person closed itself.
pub(crate) fn browser_inspector_state(
    thread: &str,
    cx: &App,
) -> Result<bool, browser_inspector::Refusal> {
    let id = browser_selected(thread, cx).ok_or(browser_inspector::Refusal::NoSuchTab)?;
    let panels = panels(cx).ok_or(browser_inspector::Refusal::RuntimeUnavailable)?;
    let panels = panels.read(cx);
    let (request, page) = panels.inspector_request(thread, &id);
    let Some(control) = panels
        .browser_tabs
        .get(thread, &id)
        .map(|tab| tab.control.clone())
    else {
        return Err(browser_inspector::Refusal::NoSuchTab);
    };
    // An open inspector must still be closable after its page navigates to a
    // non-committed address or starts loading. Only opening is gated.
    if let Some(page) = page.as_ref() {
        if browser_inspector::Page::has_dev_tools(page) {
            let ptr = WebPanels::inspector_page(page);
            let (same, present) = {
                let owner = panels.inspector.borrow();
                (
                    owner.owner().is_some_and(|owner| {
                        owner.thread == thread && owner.tab == id && owner.page == ptr
                    }),
                    owner.owner().is_some(),
                )
            };
            if !same {
                if present {
                    panels.close_previous_inspector();
                }
                panels.inspector.borrow_mut().open(thread, &id, ptr);
            }
            control.set_inspected(true);
            return Ok(true);
        }
    }
    control.set_inspected(false);
    let _ = panels.inspector.borrow_mut().close_tab(thread, &id);
    browser_inspector::route(request)?;
    if control.active() || control.mutating() {
        return Err(browser_inspector::Refusal::AgentChanging);
    }
    Ok(false)
}

/// Opens or closes the inspector for the selected page. This is only reached
/// from the app's human Browser menu; no Runner or page script calls it.
pub(crate) fn browser_toggle_inspector(
    thread: &str,
    id: &str,
    cx: &mut App,
) -> Result<bool, browser_inspector::Refusal> {
    let panels = panels(cx).ok_or(browser_inspector::Refusal::RuntimeUnavailable)?;
    if browser_selected(thread, cx).as_deref() != Some(id) {
        return Err(browser_inspector::Refusal::NotSelected);
    }
    panels.update(cx, |panels, cx| {
        let (request, page) = panels.inspector_request(thread, id);
        let page = page.ok_or(browser_inspector::Refusal::NotReady)?;
        let tab = panels
            .browser_tabs
            .get(thread, id)
            .cloned()
            .ok_or(browser_inspector::Refusal::NoSuchTab)?;
        let ptr = WebPanels::inspector_page(&page);
        // Closing stays possible even when the document has since become
        // loading or non-web; the open path below is what route gates.
        if browser_inspector::Page::has_dev_tools(&page) {
            if !panels.close_inspector_page(thread, id, &page) {
                browser_inspector::close_if_open(&page);
            }
            tab.control.set_inspected(false);
            let _ = panels.inspector.borrow_mut().close_tab(thread, id);
            cx.notify();
            return Ok(false);
        }
        browser_inspector::route(request)?;
        if tab.control.active() || tab.control.mutating() {
            return Err(browser_inspector::Refusal::AgentChanging);
        }
        panels.close_previous_inspector();
        if !browser_inspector::toggle(request, &page)? {
            tab.control.set_inspected(false);
            let _ = panels.inspector.borrow_mut().close_tab(thread, id);
            cx.notify();
            return Ok(false);
        }
        tab.control.set_inspected(true);
        panels.inspector.borrow_mut().open(thread, id, ptr);
        cx.notify();
        Ok(true)
    })
}

pub(crate) fn navigate_browser(thread: &str, url: &str, cx: &mut App) -> bool {
    let id = match browser_selected(thread, cx) {
        Some(id) => id,
        None => {
            let Some(tab) = browser_add(thread, url, cx) else {
                return false;
            };
            browser_select(thread, &tab.id, cx);
            tab.id
        }
    };
    navigate_browser_tab(thread, &id, url, cx)
}

pub(crate) fn navigate_browser_tab(thread: &str, id: &str, url: &str, cx: &mut App) -> bool {
    let Some(panels) = panels(cx) else {
        return false;
    };
    let key = browser_key(thread, id);
    let (exists, page) = panels.update(cx, |p, cx| {
        let Some(tabs) = p.browser_tabs.tabs.get_mut(thread) else {
            return (false, None);
        };
        let Some(tab) = tabs.iter_mut().find(|tab| tab.id == id) else {
            return (false, None);
        };
        tab.url = url.to_owned();
        tab.control.invalidate();
        p.failed.remove(&key);
        p.browser_urls.insert(key.clone(), url.to_owned());
        #[cfg(target_os = "macos")]
        if let Some(pending) = p.pending_named.get_mut(&key) {
            pending.url = url.to_owned();
        }
        cx.notify();
        (true, p.page(&key).cloned())
    });
    if let Some(page) = page {
        page.load(url);
    }
    exists
}

fn browser_key(thread: &str, id: &str) -> String {
    format!("browser:{thread}:{id}")
}

pub(crate) fn open_background_browser(
    thread: &str,
    url: &str,
    isolated: bool,
    window: &mut Window,
    cx: &mut App,
) -> Result<BrowserTab, &'static str> {
    if browser_at_capacity(cx) {
        return Err("The open Browser tab limit has been reached.");
    }
    let parent = native_view(window).ok_or("The Browser's window has no native view.")?;
    let panels = panels(cx).ok_or("The web runtime is unavailable.")?;
    let tab = browser_add_agent_mode(thread, url, isolated, cx)
        .ok_or("Could not allocate a Browser tab.")?;
    let key = browser_key(thread, &tab.id);
    let made = panels.update(cx, |p, cx| {
        p.making.insert(key.clone());
        p.make(
            key.clone(),
            "about:blank".to_owned(),
            PanelKind::Browser,
            parent,
            window.window_handle(),
            cx,
        );
        if let Some(page) = p.page(&key) {
            page.set_bounds(0., 0., 960., 720., 720.);
            page.begin_direct_action();
            page.load(url);
            true
        } else {
            false
        }
    });
    if made {
        Ok(tab)
    } else {
        browser_close(thread, &tab.id, cx);
        Err("Chromium couldn't start a page in the new tab.")
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn begin_named_browser(
    thread: &str,
    profile: &str,
    url: &str,
    window: &mut Window,
    cx: &mut App,
) -> Result<PendingNamedBrowser, String> {
    if browser_at_capacity(cx) {
        return Err("The open Browser tab limit has been reached.".into());
    }
    if native_view(window).is_none() {
        return Err("The Browser's window has no native view.".to_owned());
    }
    let owner = OwnerId::parse(thread).map_err(|_| named_stage_error())?;
    let profile = ProfileId::parse(profile)
        .map_err(|_| "That named Browser profile isn't available.".to_owned())?;
    let Some(panels) = panels(cx) else {
        return Err("The web runtime is unavailable.".into());
    };
    let binding = panels
        .update(cx, |p, _| {
            p.named_profiles.restore_reference(&owner, profile.as_str())
        })
        .map_err(|_| "That named Browser profile isn't available.".to_owned())?;
    let tab = browser_add_named(thread, url, binding.clone(), cx)
        .ok_or("Could not allocate a Browser tab.")?;
    let key = browser_key(thread, &tab.id);
    let tab_id = match TabId::parse(&tab.id) {
        Ok(tab_id) => tab_id,
        Err(_) => {
            browser_close(thread, &tab.id, cx);
            return Err(named_stage_error());
        }
    };
    let prepared = panels.update(cx, |p, _| {
        p.named_profiles.prepare_page_with_file_host(
            &owner,
            &binding,
            tab_id,
            Some(Arc::clone(&tab.file_host) as Arc<dyn threadbear_web::FileAttachmentHost>),
        )
    });
    let prepared = match prepared {
        Ok(prepared) => prepared,
        Err(error) => {
            browser_close(thread, &tab.id, cx);
            return Err(named_profile_error(error));
        }
    };
    let generation = binding.generation();
    let ready: NamedReadyFuture = Box::pin(prepared.ready());
    panels.update(cx, |p, _| {
        // Keep the first drawn frame from asking for a second lease.
        p.making.insert(key.clone());
        p.pending_named.insert(
            key.clone(),
            PendingNamedPage {
                prepared,
                window: window.window_handle(),
                url: url.to_owned(),
                thread: thread.to_owned(),
                tab: tab.id.clone(),
                generation,
            },
        );
    });
    Ok(PendingNamedBrowser {
        key,
        thread: thread.to_owned(),
        control_generation: tab.control.generation.get(),
        tab,
        ready: Some(ready),
    })
}

/// Finishes a prepared named Browser open. The page starts at `about:blank`;
/// the requested URL loads only after the tab, binding, lease and window all
/// still hold. On error the prepared lease is already dropped and the caller
/// closes the tab.
#[cfg(target_os = "macos")]
pub(crate) fn finish_named_browser(
    pending: &PendingNamedBrowser,
    window: &mut Window,
    cx: &mut App,
) -> Result<BrowserTab, String> {
    if pending.changed() {
        return Err("The Browser tab changed while its named profile was starting.".into());
    }
    let Some(panels) = panels(cx) else {
        return Err("The web runtime is unavailable.".into());
    };
    panels.update(cx, |p, cx| p.finish_direct_named(&pending.key, window, cx))
}

/// Releases the pending lease without navigating. A person who has already
/// changed the tab keeps it and its current address.
#[cfg(target_os = "macos")]
pub(crate) fn abandon_named_browser(pending: PendingNamedBrowser, cx: &mut App) {
    if let Some(panels) = panels(cx) {
        panels.update(cx, |p, cx| {
            p.pending_named.remove(&pending.key);
            p.making.remove(&pending.key);
            cx.notify();
        });
    }
    if !pending.changed() {
        browser_close(&pending.thread, &pending.tab.id, cx);
    }
}

pub(crate) fn browser_view(
    thread: &str,
    url: &str,
    main: bool,
    window: &mut Window,
    cx: &mut App,
) -> AnyElement {
    let Some(panels) = panels(cx) else {
        return note("The web runtime is unavailable.", cx);
    };
    let Some(id) = browser_selected(thread, cx) else {
        return note("There is no selected Browser tab.", cx);
    };
    let key = browser_key(thread, &id);
    let url = panels
        .read(cx)
        .browser_urls
        .get(&key)
        .cloned()
        .unwrap_or_else(|| url.to_owned());
    let open = Some(Opener {
        url: url.clone(),
        tip: threadbear_core::tr!("Open in browser").into(),
    });
    let window_handle = window.window_handle();
    let body = match running(&key, "this page", main, open.clone(), window, cx) {
        Ok(parent) => slot(
            Slot {
                panels: &panels,
                key: &key,
                url: &url,
                parent,
                window: window_handle,
                open,
            },
            || PanelKind::Browser,
            cx,
        ),
        Err(instead) => instead,
    };
    #[cfg(target_os = "macos")]
    if let Some(page) = panels.read(cx).page(&key).cloned() {
        let mut bars = Vec::new();
        if let Some(bar) = browser_auth::offer_bar(thread, &id, &page, window, cx) {
            bars.push(bar);
        }
        if let Some(bar) = browser_permission::offer_bar(thread, &id, &page, window, cx) {
            bars.push(bar);
        }
        if let Some(bar) = browser_file::offer_bar(thread, &id, &page, window, cx) {
            bars.push(bar);
        }
        if !bars.is_empty() {
            return v_flex()
                .size_full()
                .children(bars)
                .child(div().flex_1().min_h_0().child(body))
                .into_any_element();
        }
    }
    body
}

fn public_page(
    panels: &Entity<WebPanels>,
    key: &str,
    url: &str,
    main: bool,
    window: &mut Window,
    cx: &mut App,
) -> AnyElement {
    let open = Some(Opener {
        url: url.to_owned(),
        tip: threadbear_core::tr!("Open in browser").into(),
    });
    if !loads_in_panel(url) {
        return away(
            "This panel's page isn't a web page, so it opens outside the app.",
            open,
            cx,
        );
    }
    let window_handle = window.window_handle();
    match running(
        &format!("web-panel-{key}"),
        "this panel's page",
        main,
        open.clone(),
        window,
        cx,
    ) {
        Ok(parent) => slot(
            Slot {
                panels,
                key,
                url,
                parent,
                window: window_handle,
                open,
            },
            || PanelKind::Patch,
            cx,
        ),
        Err(instead) => instead,
    }
}

/// The window's view once Chromium's running here, or what to show until it
/// is: the question, why not, or a note while it starts.
fn running(
    id: &str,
    wants: &str,
    main: bool,
    open: Option<Opener>,
    window: &mut Window,
    cx: &mut App,
) -> Result<*mut c_void, AnyElement> {
    if !main {
        // Its view is one per page, kept in the main window.
        return Err(away(
            "This panel's page shows when it's in the main window.",
            open,
            cx,
        ));
    }
    let Some(runtime) = web_runtime::runtime(cx) else {
        return Err(away(
            "There's no web runtime here, so this page opens in your browser.",
            open,
            cx,
        ));
    };
    if runtime.read(cx).state == State::Ready {
        if runtime.update(cx, |r, cx| r.ensure_engine(cx)) {
            return native_view(window)
                .ok_or_else(|| away("The window has no view to show the page in.", open, cx));
        }
        return Err(match &runtime.read(cx).engine {
            Engine::Failed(why) => away_with(
                &format!("The web runtime didn't start: {why}"),
                web_runtime::try_again_button("web-panel-try-again", cx),
                open,
                cx,
            ),
            _ => starting(cx),
        });
    }
    if let Some(prompt) = web_runtime::prompt(id, wants, cx) {
        let p = palette(cx);
        return Err(v_flex()
            .size_full()
            .items_center()
            .justify_center()
            .gap(px(14.))
            .p(px(24.))
            .child(div().max_w(px(320.)).child(prompt))
            .children(open.map(|o| open_button(&o, p, cx)))
            .into_any_element());
    }
    let why = match &runtime.read(cx).state {
        State::Unavailable => {
            "There's no web runtime for this system yet, so this page opens in your browser."
        }
        _ => "This page shows here once the web runtime is installed (Settings > Advanced).",
    };
    Err(away(why, open, cx))
}

fn starting(cx: &App) -> AnyElement {
    let secondary = style::secondary_text(cx);
    v_flex()
        .size_full()
        .items_center()
        .justify_center()
        .gap(px(10.))
        .child(Spinner::new().color(secondary).with_size(px(14.)))
        .child(
            div()
                .text_size(px(style::size::LABEL))
                .text_color(secondary)
                .child(tr!("Starting the web runtime…")),
        )
        .into_any_element()
}

/// A grey line in the middle of the pane (`PaneNote`).
fn note(text: &str, cx: &App) -> AnyElement {
    crate::files::pane_note(text, palette(cx)).into_any_element()
}

/// A line saying why the page isn't here, and Open in browser.
fn away(text: &str, open: Option<Opener>, cx: &App) -> AnyElement {
    away_with(text, None, open, cx)
}

/// `away` with a button of its own beside Open in browser.
fn away_with(text: &str, button: Option<AnyElement>, open: Option<Opener>, cx: &App) -> AnyElement {
    let p = palette(cx);
    v_flex()
        .size_full()
        .items_center()
        .justify_center()
        .gap(px(12.))
        .p(px(24.))
        .child(
            div()
                .max_w(px(320.))
                .text_center()
                .text_size(px(style::size::LABEL))
                .line_height(px(18.))
                .text_color(p.secondary)
                .child(text.to_owned()),
        )
        .child(
            h_flex()
                .gap(px(8.))
                .children(button)
                .children(open.map(|o| open_button(&o, p, cx))),
        )
        .into_any_element()
}

fn open_button(open: &Opener, _p: Palette, cx: &App) -> AnyElement {
    let url = open.url.clone();
    PushButton::new("web-panel-open", "Open in browser", open.tip.clone())
        .render(cx, move |_, _, cx| crate::files::open_web(&url, cx))
}

// ---------------------------------------------------------------- the bar

/// A pane panel's buttons at the end of its bar in the dock (`DockPaneButtons`):
/// for a page, Back once it's moved on from its own page, Reload and Open in
/// browser; for the Convex panel, New deploy key, Reload and Open in browser.
/// A pinned panel's are for its own thread's panel and page.
pub(crate) fn bar_buttons(app: &Threadbear, panel_id: &str, cx: &mut App) -> Option<AnyElement> {
    let (thread, panel_id, pinned) = match threadbear_core::pinned_panels::pinned(panel_id) {
        Some((thread, id)) => ((**app.threads.get(thread)?).clone(), id, true),
        None => (app.pane_thread()?, panel_id, false),
    };
    let panel = thread
        .panels()
        .into_iter()
        .find(|p| p.id == panel_id && p.kind == "url")?;
    // Over a preview the side pane draws its own bar.
    if !pinned
        && app
            .side
            .read(cx)
            .previews
            .get(&thread.id)
            .is_some_and(|pv| pv.from == panel_id)
    {
        return None;
    }
    let panels = panels(cx)?;
    let p = palette(cx);
    let mut row = h_flex().flex_none().items_center().pr(px(4.));
    if let Some(configured) = &panel.convex {
        let selected = panels.read(cx).selected(configured);
        let key = page_key(format!("convex:{selected}"), pinned);
        let page = panels.read(cx).page(&key).cloned();
        // A key and a reload only mean something with the dashboard here.
        let here = web_runtime::runtime(cx).is_some_and(|r| r.read(cx).engine == Engine::Running);
        if here {
            let (renew, reload) = (panels, page.clone());
            let deployment = selected.clone();
            row = row.child(bar_button(
                "web-bar-key",
                "key",
                format!("Make a new deploy key for {selected}, if the old one was revoked"),
                false,
                p,
                move |cx| {
                    renew.update(cx, |p, cx| p.renew(&deployment, cx));
                },
            ));
            row = row.child(bar_button(
                "web-bar-reload",
                "arrow.clockwise",
                "Reload panel".into(),
                page.as_ref().is_some_and(|pg| pg.loading()),
                p,
                move |_| {
                    if let Some(page) = &reload {
                        page.reload();
                    }
                },
            ));
        }
        if let Some(url) = convex::browser_url(&selected) {
            row = row.child(bar_button(
                "web-bar-open",
                "arrow.up.right",
                format!("Open {selected} in browser"),
                false,
                p,
                move |cx| {
                    crate::files::open_web(&url, cx);
                },
            ));
        }
        return Some(row.into_any_element());
    }
    let url = panel.url.filter(|u| !u.trim().is_empty())?;
    let page = panels
        .read(cx)
        .page(&page_key(url.clone(), pinned))
        .cloned();
    // Its own page moved on to another (a same-site link, a script's
    // window.open): back a page at a time.
    if let Some(page) = page.clone().filter(|pg| pg.can_go_back()) {
        row = row.child(bar_button(
            "web-bar-back",
            "chevron.left",
            "Back".into(),
            false,
            p,
            move |_| page.go_back(),
        ));
    }
    // Pin notes on the page for the thread's box (panel_pins.rs).
    if let (Some(page), Some(composer)) = (page.clone(), app.composers.get(&thread.id)) {
        let key = page_key(url.clone(), pinned);
        let on = crate::panel_pins::active(&key);
        let composer = composer.downgrade();
        row = row.child(bar_button(
            "web-bar-pins",
            if on { "paperplane" } else { "pin" },
            if on {
                "Send these notes to the message box".into()
            } else {
                "Pin notes on the page for the agent".into()
            },
            false,
            p,
            move |cx| crate::panel_pins::press(key.clone(), page.clone(), composer.clone(), cx),
        ));
    }
    if let Some(page) = page {
        let loading = page.loading();
        row = row.child(bar_button(
            "web-bar-reload",
            "arrow.clockwise",
            "Reload the panel's own page".into(),
            loading,
            p,
            move |_| page.reload(),
        ));
    }
    row = row.child(bar_button(
        "web-bar-open",
        "arrow.up.right",
        "Open in browser".into(),
        false,
        p,
        move |cx| {
            // The panel's page is the patch's to say: a web page opens, anything
            // else goes through the gate's rules as any link does.
            if loads_in_panel(&url) && !url.starts_with("data:") {
                crate::files::open_web(&url, cx);
            } else {
                crate::open_gate::open_link(&url, crate::open_gate::Origin::OtherMac, "", cx);
            }
        },
    ));
    Some(row.into_any_element())
}

/// `PaneHeaderButton`: a 26-point square with its symbol, grey until the
/// pointer's on it. `busy` shows a spinner in its place while what it
/// started is under way (a reload), and still takes a click.
fn bar_button(
    id: &'static str,
    symbol: &str,
    tip: String,
    busy: bool,
    p: Palette,
    action: impl Fn(&mut App) + 'static,
) -> AnyElement {
    let hover = p.hover;
    let fg = p.fg;
    let body: AnyElement = if busy {
        Spinner::new()
            .color(p.secondary)
            .with_size(px(11.))
            .into_any_element()
    } else {
        icon(symbol, style::size::LABEL, p.secondary).into_any_element()
    };
    tipped(
        div()
            .id(id)
            .size(px(26.))
            .flex()
            .flex_none()
            .items_center()
            .justify_center()
            .rounded(px(6.))
            .hover(move |s| s.bg(hover).text_color(fg))
            .cursor_pointer()
            .child(body),
        tip,
    )
    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
    .on_click(move |_, _, cx| action(cx))
    .into_any_element()
}

// ---------------------------------------------------------------- Convex

impl WebPanels {
    fn selected(&self, configured: &Deployment) -> String {
        self.selections
            .get(&configured.deployment)
            .cloned()
            .unwrap_or_else(|| configured.deployment.clone())
    }

    fn select(&mut self, configured: &Deployment, deployment: &str, cx: &mut Context<Self>) {
        self.selections
            .insert(configured.deployment.clone(), deployment.to_owned());
        save_selections(&self.selections);
        // Every panel showing that project now wants that deployment's key.
        let states: Vec<String> = self
            .convex
            .iter()
            .filter(|(_, s)| s.configured.deployment == configured.deployment)
            .map(|(k, _)| k.clone())
            .collect();
        for key in states {
            self.fetch(&key, cx);
        }
        cx.notify();
    }

    /// The panel's state, made (and its lookups started) the first time it's drawn.
    fn ensure_convex(
        &mut self,
        state_key: &str,
        thread: &ThreadSummary,
        panel: &Panel,
        configured: &Deployment,
        keys: bool,
        cx: &mut Context<Self>,
    ) {
        if !self.convex.contains_key(state_key) {
            self.convex.insert(
                state_key.to_owned(),
                ConvexState {
                    thread: thread.id.clone(),
                    panel: panel.id.clone(),
                    configured: configured.clone(),
                    loading_choices: true,
                    ..Default::default()
                },
            );
            self.load_choices(state_key, false, cx);
        }
        // A key only once there's a page to give it to: the runner makes
        // one on Convex the first time.
        let state = &self.convex[state_key];
        let wants = self.selected(configured);
        let has = state.key.as_ref().is_some_and(|k| k.deployment == wants)
            || state.fetching.as_deref() == Some(wants.as_str())
            || state.failure.is_some()
            || state.sign_in.is_some();
        if keys && !has {
            self.fetch(state_key, cx);
        }
    }

    fn load_choices(&mut self, state_key: &str, refresh: bool, cx: &mut Context<Self>) {
        let (Some(client), Some(state)) = (self.client.clone(), self.convex.get_mut(state_key))
        else {
            return;
        };
        state.loading_choices = true;
        let params =
            json!({ "threadId": state.thread, "panelId": state.panel, "refresh": refresh });
        let state_key = state_key.to_owned();
        cx.spawn(async move |this, cx| {
            let answer = crate::call(client, "panels.convexDeployments", params).await;
            this.update(cx, |p, cx| {
                let selected = p.convex.get(&state_key).map(|s| p.selected(&s.configured));
                let Some(state) = p.convex.get_mut(&state_key) else {
                    return;
                };
                match answer
                    .map(|v| serde_json::from_value::<convex::Choices>(v).unwrap_or_default())
                {
                    Ok(listed) => {
                        state.choices =
                            convex::with_configured(listed.deployments, &state.configured);
                        state.note = listed.note;
                    }
                    Err(e) => {
                        state.choices = convex::with_configured(Vec::new(), &state.configured);
                        state.note =
                            Some(format!("Couldn't load other deployments: {}", e.message));
                    }
                }
                state.loading_choices = false;
                let configured = state.configured.clone();
                // A remembered choice the project no longer has: back to its own.
                if selected.is_some_and(|s| !state.choices.iter().any(|c| c.deployment == s)) {
                    p.select(&configured, &configured.deployment, cx);
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
        cx.notify();
    }

    /// Asks the runner for the shown deployment's key (`panels.convexKey`),
    /// renewing it if New deploy key was pressed for it.
    fn fetch(&mut self, state_key: &str, cx: &mut Context<Self>) {
        let Some(client) = self.client.clone() else {
            return;
        };
        let Some(configured) = self.convex.get(state_key).map(|s| s.configured.clone()) else {
            return;
        };
        let target = self.selected(&configured);
        let renew = self.renewing.remove(&target);
        let Some(state) = self.convex.get_mut(state_key) else {
            return;
        };
        if renew || state.key.as_ref().is_some_and(|k| k.deployment != target) {
            state.key = None;
        }
        state.failure = None;
        state.fetching = Some(target.clone());
        let params = json!({ "threadId": state.thread, "panelId": state.panel, "deployment": target, "renew": renew });
        let state_key = state_key.to_owned();
        cx.spawn(async move |this, cx| {
            let answer = crate::call(client, "panels.convexKey", params).await;
            this.update(cx, |p, cx| {
                let now = p.convex.get(&state_key).map(|s| p.selected(&s.configured));
                let Some(state) = p.convex.get_mut(&state_key) else {
                    return;
                };
                // A newer choice was made while this was on its way.
                if now.as_deref() != Some(target.as_str())
                    || state.fetching.as_deref() != Some(target.as_str())
                {
                    return;
                }
                state.fetching = None;
                match answer.map(serde_json::from_value::<Key>) {
                    Ok(Ok(key)) => {
                        state.key = Some(key);
                        state.sign_in_failure = None;
                    }
                    Ok(Err(_)) => {
                        state.failure = Some((
                            "The runner's answer had no deploy key in it.".into(),
                            -32000,
                        ))
                    }
                    Err(e) => state.failure = Some((e.message, e.code)),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
        cx.notify();
    }

    /// New deploy key: drops the page with the old key and asks for a fresh one.
    fn renew(&mut self, deployment: &str, cx: &mut Context<Self>) {
        self.forget(&format!("convex:{deployment}"));
        self.forget(&pinned_key(&format!("convex:{deployment}")));
        self.renewing.insert(deployment.to_owned());
        let states: Vec<String> = self
            .convex
            .iter()
            .filter(|(_, s)| self.selected(&s.configured) == deployment)
            .map(|(k, _)| k.clone())
            .collect();
        for key in states {
            if let Some(state) = self.convex.get_mut(&key) {
                state.key = None;
            }
            self.fetch(&key, cx);
        }
        cx.notify();
    }

    /// Signs the runner's Convex CLI in (`panels.convexLogin`): opens its page
    /// in the browser on this Mac (any browser can approve it, so another
    /// Mac's runner works too), polls until it's done, then asks for the key.
    fn sign_in(&mut self, state_key: &str, force: bool, cx: &mut Context<Self>) {
        let Some(client) = self.client.clone() else {
            return;
        };
        let Some(state) = self.convex.get_mut(state_key) else {
            return;
        };
        state.sign_in_failure = None;
        state.sign_in = Some(Login {
            state: "waiting".into(),
            ..Default::default()
        });
        let (thread, panel) = (state.thread.clone(), state.panel.clone());
        let key = state_key.to_owned();
        let task = cx.spawn(async move |this, cx| {
            let mut answer = crate::call(
                client.clone(),
                "panels.convexLogin",
                json!({ "threadId": thread, "panelId": panel, "force": force }),
            )
            .await
            .map(|v| serde_json::from_value::<Login>(v).unwrap_or_default());
            if let Ok(started) = &answer {
                if let Some(page) = started.page() {
                    cx.update(|cx| crate::files::open_web(&page, cx));
                }
            }
            loop {
                let now = match &answer {
                    Ok(now) if now.state == "waiting" => now.clone(),
                    _ => break,
                };
                // A page that isn't Convex's, first or on a later look:
                // nothing to open, and the sign-in stops saying so.
                if let Some(refused) = now.refused_page() {
                    let _ = this.update(cx, |p, cx| {
                        if let Some(s) = p.convex.get_mut(&key) {
                            s.sign_in = None;
                            s.sign_in_failure = Some(refused);
                        }
                        cx.notify();
                    });
                    return;
                }
                let _ = this.update(cx, |p, cx| {
                    if let Some(s) = p.convex.get_mut(&key) {
                        s.sign_in = Some(now);
                    }
                    cx.notify();
                });
                cx.background_executor().timer(Duration::from_secs(2)).await;
                answer = crate::call(
                    client.clone(),
                    "panels.convexLogin",
                    json!({ "threadId": thread, "panelId": panel, "check": true }),
                )
                .await
                .map(|v| serde_json::from_value::<Login>(v).unwrap_or_default());
            }
            let _ = this.update(cx, |p, cx| {
                let Some(s) = p.convex.get_mut(&key) else {
                    return;
                };
                s.sign_in = None;
                match answer {
                    Ok(done) if done.state == "done" => {
                        s.failure = None;
                        p.load_choices(&key, true, cx);
                        p.fetch(&key, cx);
                    }
                    Ok(other) => {
                        s.sign_in_failure = Some(
                            other
                                .message
                                .unwrap_or_else(|| "The sign-in didn't finish. Try again.".into()),
                        )
                    }
                    Err(e) => s.sign_in_failure = Some(e.message),
                }
                cx.notify();
            });
        });
        if let Some(state) = self.convex.get_mut(state_key) {
            state.sign_in_task = Some(task);
        }
        cx.notify();
    }

    fn stop_sign_in(&mut self, state_key: &str, cx: &mut Context<Self>) {
        if let Some(state) = self.convex.get_mut(state_key) {
            state.sign_in_task = None;
            state.sign_in = None;
        }
        cx.notify();
    }
}

/// Where Convex's embedded dashboard is: Convex's own, or in a scripted app
/// a stand-in a spec serves (THREADBEAR_CONVEX_EMBEDDED), so the key's way
/// into the page can be checked without Convex. Never in a release build:
/// the page gets a deploy key.
fn embedded() -> String {
    #[cfg(feature = "automation")]
    if let Some(url) = std::env::var("THREADBEAR_CONVEX_EMBEDDED")
        .ok()
        .filter(|u| u.starts_with("http://127.0.0.1:"))
    {
        return url;
    }
    convex::EMBEDDED.to_owned()
}

#[expect(
    clippy::too_many_arguments,
    reason = "baselined when the lint was turned on (20 Nov 2026); take it off when this is next split up"
)]
fn convex_view(
    panels: &Entity<WebPanels>,
    thread: &ThreadSummary,
    panel: &Panel,
    configured: &Deployment,
    main: bool,
    pinned: bool,
    window: &mut Window,
    cx: &mut App,
) -> AnyElement {
    let state_key = format!("{}/{}", thread.id, panel.id);
    let selected = panels.read(cx).selected(configured);
    let open = convex::browser_url(&selected).map(|url| Opener {
        url,
        tip: format!("Open {selected} in browser"),
    });
    // The page, if Chromium's running here; else what's shown instead.
    let parent = running(
        &format!("convex-panel-{}", panel.id),
        "the Convex dashboard here",
        main,
        open.clone(),
        window,
        cx,
    );
    panels.update(cx, |p, cx| {
        p.ensure_convex(&state_key, thread, panel, configured, parent.is_ok(), cx)
    });
    let header = convex_header(panels, &state_key, configured, &selected, window, cx);
    let window_handle = window.window_handle();
    let body = match parent {
        Err(instead) => instead,
        Ok(parent) => convex_body(
            ConvexBody {
                panels,
                state_key: &state_key,
                selected: &selected,
                pinned,
                parent,
                window: window_handle,
                open,
            },
            cx,
        ),
    };
    v_flex()
        .size_full()
        .child(header)
        .child(div().h(px(1.)).flex_none().bg(style::hairline(cx)))
        .child(div().flex_1().min_h_0().child(body))
        .into_any_element()
}

/// The project, the deployment menu and the deployment's name, with the
/// runner's note on what it couldn't list under them.
fn convex_header(
    panels: &Entity<WebPanels>,
    state_key: &str,
    configured: &Deployment,
    selected: &str,
    window: &mut Window,
    cx: &mut App,
) -> AnyElement {
    let p = palette(cx);
    let state = panels.read(cx).convex.get(state_key);
    let loading = state.is_none_or(|s| s.loading_choices);
    let choices = state.map(|s| s.choices.clone()).unwrap_or_default();
    let label = convex::label(&choices, selected).to_owned();
    let note = state.and_then(|s| s.note.clone());
    let mut row = h_flex().gap(px(8.)).items_center().min_w_0();
    if let (Some(project), Some(tip)) = (&configured.project, configured.project_tip()) {
        row = row.child(tipped_as(
            div()
                .id("convex-project")
                .flex_none()
                .text_size(px(style::size::LABEL))
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(p.fg)
                .child(project.clone()),
            tip,
            gpui_kit::Role::GenericContainer,
        ));
    }
    let view = native_view(window);
    let (menu_panels, menu_key, menu_configured) =
        (panels.clone(), state_key.to_owned(), configured.clone());
    let hover = p.hover;
    let mut menu = div()
        .id("convex-deployment-menu")
        .flex_none()
        .h(px(22.))
        .px(px(6.))
        .flex()
        .items_center()
        .gap(px(4.))
        .rounded(px(5.))
        .text_size(px(style::size::LABEL))
        .font_weight(FontWeight::MEDIUM)
        .text_color(p.fg)
        .child(label)
        .child(icon("chevron.down", style::size::SMALL - 2., p.secondary));
    if loading {
        menu = menu.opacity(0.5);
    } else {
        menu = menu
            .cursor_pointer()
            .hover(move |s| s.bg(hover))
            .on_click(move |event, _, cx| {
                let at = event.position();
                open_deployment_menu(&menu_panels, &menu_key, &menu_configured, view, at, cx);
            });
    }
    row = row.child(tipped(menu, "Choose the deployment shown in this panel"));
    row = row.child(tipped_as(
        div()
            .id("convex-deployment")
            .min_w_0()
            .truncate()
            .font_family(cx.theme().mono_font_family.clone())
            .text_size(px(style::size::SMALL))
            .text_color(p.secondary)
            .child(selected.to_owned()),
        selected.to_owned(),
        gpui_kit::Role::GenericContainer,
    ));
    row = row.child(div().flex_1());
    if loading {
        row = row.child(Spinner::new().color(p.secondary).with_size(px(10.)));
    }
    let mut header = v_flex()
        .flex_none()
        .gap(px(6.))
        .px(px(12.))
        .py(px(8.))
        .child(row);
    if let Some(note) = note {
        header = header.child(tipped_as(
            div()
                .id("convex-choices-note")
                .text_size(px(style::size::SMALL))
                .line_height(px(15.))
                .text_color(p.secondary)
                .line_clamp(2)
                .child(note.clone()),
            note,
            gpui_kit::Role::GenericContainer,
        ));
    }
    header.into_any_element()
}

/// The deployment menu, native so it comes up over the page: each choice
/// with its label and name, ticked when shown, then Refresh deployments.
fn open_deployment_menu(
    panels: &Entity<WebPanels>,
    state_key: &str,
    configured: &Deployment,
    view: Option<*mut c_void>,
    at: Point<Pixels>,
    cx: &mut App,
) {
    let Some(view) = view else { return };
    let (choices, selected) = {
        let p = panels.read(cx);
        (
            p.convex
                .get(state_key)
                .map(|s| s.choices.clone())
                .unwrap_or_default(),
            p.selected(configured),
        )
    };
    let mut items: Vec<threadbear_web::MenuItem> = choices
        .iter()
        .map(|c| threadbear_web::MenuItem {
            title: format!("{} · {}", c.label, c.deployment),
            symbol: "server.rack".into(),
            tip: format!("Show {} in this panel", c.deployment),
            checked: c.deployment == selected,
        })
        .collect();
    items.push(threadbear_web::MenuItem::default());
    items.push(threadbear_web::MenuItem {
        title: "Refresh deployments".into(),
        symbol: "arrow.clockwise".into(),
        tip: "Look up this project's development and production deployments again".into(),
        checked: false,
    });
    let (panels, state_key, configured) =
        (panels.clone(), state_key.to_owned(), configured.clone());
    panels.update(cx, |p, cx| {
        if let Some(s) = p.convex.get_mut(&state_key) {
            s.menu_open = true;
        }
        cx.notify();
    });
    // From a task, outside the app's update: the menu's loop runs until it's
    // closed, and the windows go on drawing behind it (as alert.rs's do).
    cx.spawn(async move |cx| {
        // SAFETY: the content view of the window the menu was clicked in
        // (native_view), and this task runs on the main thread on its loop's
        // next turn. The click being handled is the menu's, so nothing has
        // asked that window to close by then.
        let chosen = unsafe {
            threadbear_web::popup_menu(view, f32::from(at.x), f32::from(at.y) + 4., &items)
        };
        cx.update(|cx| {
            panels.update(cx, |p, cx| {
                if let Some(s) = p.convex.get_mut(&state_key) {
                    s.menu_open = false;
                }
                match chosen {
                    Some(i) if i < choices.len() => {
                        p.select(&configured, &choices[i].deployment, cx)
                    }
                    Some(i) if i == items.len() - 1 => p.load_choices(&state_key, true, cx),
                    _ => {}
                }
                cx.notify();
            })
        });
    })
    .detach();
}

/// The common placement context for a Convex dashboard body.
struct ConvexBody<'a> {
    panels: &'a Entity<WebPanels>,
    state_key: &'a str,
    selected: &'a str,
    pinned: bool,
    parent: *mut c_void,
    window: gpui_kit::AnyWindowHandle,
    open: Option<Opener>,
}

/// The dashboard once there's a key, the sign-in under way, why there's no
/// key with what to do about it, or a note while it's asked for.
fn convex_body(scope: ConvexBody<'_>, cx: &mut App) -> AnyElement {
    let ConvexBody {
        panels,
        state_key,
        selected,
        pinned,
        parent,
        window,
        open,
    } = scope;
    let p = palette(cx);
    let (key, sign_in, failure, sign_in_failure, loading) = {
        let s = panels.read(cx).convex.get(state_key);
        (
            s.and_then(|s| s.key.clone()),
            s.and_then(|s| s.sign_in.clone()),
            s.and_then(|s| s.failure.clone()),
            s.and_then(|s| s.sign_in_failure.clone()),
            s.is_none_or(|s| s.loading_choices),
        )
    };
    if let Some(key) = key.filter(|k| k.deployment == selected) {
        let url = embedded();
        let origin = convex::origin_of(&url);
        let script = move || PanelKind::Convex {
            credentials_script: convex::credentials_script(&key, &origin),
        };
        let key = page_key(format!("convex:{selected}"), pinned);
        return slot(
            Slot {
                panels,
                key: &key,
                url: &url,
                parent,
                window,
                open,
            },
            script,
            cx,
        );
    }
    let words = |text: String, color: Hsla, weight: FontWeight| {
        div()
            .max_w(px(320.))
            .text_center()
            .text_size(px(style::size::LABEL))
            .line_height(px(18.))
            .font_weight(weight)
            .text_color(color)
            .child(text)
    };
    let column = || {
        v_flex()
            .size_full()
            .items_center()
            .justify_center()
            .gap(px(12.))
            .p(px(24.))
    };
    if let Some(login) = sign_in.filter(|l| l.state == "waiting") {
        let stop = (panels.clone(), state_key.to_owned());
        let mut buttons = h_flex().gap(px(8.));
        if let Some(page) = login.page() {
            buttons = buttons.child(
                PushButton::new(
                    "convex-sign-in-again",
                    "Open the page again",
                    "Open Convex's sign-in page in your browser",
                )
                .render(cx, move |_, _, cx| crate::files::open_web(&page, cx)),
            );
        }
        buttons = buttons.child(
            PushButton::new(
                "convex-sign-in-cancel",
                "Cancel",
                "Stop waiting for the sign-in",
            )
            .render(cx, move |_, _, cx| {
                stop.0.update(cx, |p, cx| p.stop_sign_in(&stop.1, cx))
            }),
        );
        return column()
            .child(Spinner::new().color(p.secondary).with_size(px(14.)))
            .child(words("Approve the sign-in in your browser.".into(), p.fg, FontWeight::MEDIUM))
            .children(login.code.map(|code| words(format!("Convex shows the code {code}. The dashboard opens here once you've approved it."), p.secondary, FontWeight::NORMAL)))
            .child(buttons)
            .into_any_element();
    }
    if let Some((message, code)) = failure {
        let mut col = column();
        if code == convex::SIGNED_OUT {
            col = col
                .child(words(
                    "Sign in to Convex to see this dashboard.".into(),
                    p.fg,
                    FontWeight::MEDIUM,
                ))
                .child(words(
                    "Your browser opens to approve it, then the dashboard loads here by itself."
                        .into(),
                    p.secondary,
                    FontWeight::NORMAL,
                ));
        } else {
            col = col.child(words(message, p.secondary, FontWeight::NORMAL));
        }
        if let Some(why) = sign_in_failure {
            col = col.child(
                div()
                    .max_w(px(320.))
                    .text_center()
                    .text_size(px(style::size::SMALL))
                    .text_color(p.secondary)
                    .child(why),
            );
        }
        let mut buttons = h_flex().gap(px(8.));
        if code == convex::SIGNED_OUT {
            let go = (panels.clone(), state_key.to_owned());
            buttons = buttons.child(
                PushButton::new(
                    "convex-sign-in",
                    "Sign in to Convex",
                    "Sign the runner's Convex CLI in, in your browser",
                )
                .render(cx, move |_, _, cx| {
                    go.0.update(cx, |p, cx| p.sign_in(&go.1, false, cx))
                }),
            );
        } else if code == convex::NO_ACCESS {
            let go = (panels.clone(), state_key.to_owned());
            buttons = buttons.child(
                PushButton::new(
                    "convex-sign-in-other",
                    "Sign in as someone else",
                    "Sign the runner's Convex CLI in with another Convex account",
                )
                .render(cx, move |_, _, cx| {
                    go.0.update(cx, |p, cx| p.sign_in(&go.1, true, cx))
                }),
            );
        }
        let again = (panels.clone(), state_key.to_owned());
        buttons = buttons.child(
            PushButton::new(
                "convex-try-again",
                "Try again",
                "Ask the runner for a deploy key again",
            )
            .render(cx, move |_, _, cx| {
                again.0.update(cx, |p, cx| p.fetch(&again.1, cx))
            }),
        );
        return col.child(buttons).into_any_element();
    }
    note(
        &if loading {
            "Finding deployments…".to_owned()
        } else {
            format!("Getting a deploy key for {selected}…")
        },
        cx,
    )
}

// ---------------------------------------------------------------- remembered

#[derive(Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Stored {
    /// The deployment shown, by the one a panel is configured with.
    convex_deployments: HashMap<String, String>,
}

/// A small file in the data folder, as the Files panel's choices are
/// (files_store.rs); the Swift app keeps these in UserDefaults.
fn store_path() -> std::path::PathBuf {
    threadbear_client::config::RunnerConfig::from_env()
        .home
        .join("desktop-web-panels.json")
}

fn load_selections() -> HashMap<String, String> {
    std::fs::read_to_string(store_path())
        .ok()
        .and_then(|text| serde_json::from_str::<Stored>(&text).ok())
        .unwrap_or_default()
        .convex_deployments
}

fn save_selections(selections: &HashMap<String, String>) {
    if let Ok(text) = serde_json::to_string_pretty(&Stored {
        convex_deployments: selections.clone(),
    }) {
        // Best effort: it's a preference, not data. Written whole, and only
        // this user's, as everything in the data folder is.
        let _ = threadbear_core::private_file::write(&store_path(), text.as_bytes());
    }
}

// ---------------------------------------------------------------- dumps

/// A kept page's address as the dump gives it: a pinned copy's as its own,
/// the Convex dashboard's as the embedded page.
fn dumped_url(key: &str) -> String {
    let key = key
        .strip_prefix("pin:")
        .or_else(|| key.strip_prefix("link:"))
        .unwrap_or(key);
    key.strip_prefix("convex:")
        .map_or(key.to_owned(), |_| embedded())
}

fn page_dump(key: &str, kept: Option<&Kept>, frame: u64) -> Value {
    match kept {
        None => json!({ "key": key }),
        Some(k) => {
            let (stamp, b) = k.drawn.get();
            let (x, y, w, h) = k.page.bounds();
            #[cfg(all(feature = "automation", target_os = "macos"))]
            let file_chooser = k.page.file_chooser_state().map(|[event, callback, decision, slot]| {
                json!({"event": event, "callback": callback, "decision": decision, "slot": slot})
            });
            #[cfg(not(all(feature = "automation", target_os = "macos")))]
            let file_chooser: Option<Value> = None;
            #[cfg(all(feature = "automation", target_os = "macos"))]
            let permission = k.page.permission_request().map(|p| {
                json!({
                    "id": p.id,
                    "profile": p.profile,
                    "page": p.page,
                    "document": p.document,
                    "origin": p.origin,
                    "text": browser_permission::title(&p),
                    "media": p.media.map(|m| m.bits()),
                    "prompt": p.prompt.map(|p| p.bits()),
                })
            });
            #[cfg(not(all(feature = "automation", target_os = "macos")))]
            let permission: Option<Value> = None;
            #[cfg(all(feature = "automation", target_os = "macos"))]
            let last_permission = k.page.last_permission().map(|p| {
                json!({
                    "id": p.id,
                    "page": p.page,
                    "document": p.document,
                    "origin": p.origin,
                    "reason": p.reason,
                    "granted": p.granted,
                })
            });
            #[cfg(not(all(feature = "automation", target_os = "macos")))]
            let last_permission: Option<Value> = None;
            #[cfg(all(feature = "automation", target_os = "macos"))]
            let permission_prompt_seen = k.page.permission_prompt_seen();
            #[cfg(not(all(feature = "automation", target_os = "macos")))]
            let permission_prompt_seen = false;
            #[cfg(all(feature = "automation", target_os = "macos"))]
            let authentication = k.page.auth_request().map(|a| {
                json!({
                    "id": a.id,
                    "profile": a.profile,
                    "page": a.page,
                    "document": a.document,
                    "origin": a.origin,
                    "scheme": a.scheme,
                    "text": browser_auth::title(),
                })
            });
            #[cfg(not(all(feature = "automation", target_os = "macos")))]
            let authentication: Option<Value> = None;
            #[cfg(all(feature = "automation", target_os = "macos"))]
            let last_authentication = k.page.last_auth().map(|a| {
                json!({
                    "id": a.id,
                    "page": a.page,
                    "document": a.document,
                    "origin": a.origin,
                    "reason": a.reason,
                    "granted": a.granted,
                })
            });
            #[cfg(not(all(feature = "automation", target_os = "macos")))]
            let last_authentication: Option<Value> = None;
            json!({
                "key": key,
                "url": dumped_url(&k.key),
                "address": if k.key.starts_with("owner-memory:") { String::new() } else { k.page.address() },
                "title": if k.key.starts_with("owner-memory:") { String::new() } else { k.page.title() },
                "loading": k.page.loading(),
                "loads": k.page.loads(),
                "canGoBack": k.page.can_go_back(),
                "hidden": k.page.hidden(),
                "muted": k.page.muted(),
                "hasKeyboard": k.page.has_keyboard(),
                "focusEvents": k.focus_events,
                "inputBlocked": k.page.browser_input_blocked(),
                "fileChooser": file_chooser,
                "permission": permission,
                "permissionPromptSeen": permission_prompt_seen,
                "lastPermission": last_permission,
                "authentication": authentication,
                "lastAuthentication": last_authentication,
                "placedThisFrame": stamp == frame,
                "commentCovered": !k.page.hidden() && browser_comment_cover(&k.page, frame).is_some(),
                "slot": [f32::from(b.origin.x), f32::from(b.origin.y), f32::from(b.size.width), f32::from(b.size.height)],
                "frame": [x, y, w, h],
                "picture": k.page.picture_size().map(|(w, h)| json!([w, h])),
                "popups": k.page.popup_dump(),
            })
        }
    }
}

/// The dump's `webPanels`: every page kept, and the links that left one.
pub(crate) fn dump(cx: &App) -> Value {
    let Some(panels) = panels(cx) else {
        return Value::Null;
    };
    let p = panels.read(cx);
    let frame = frame_now();
    json!({
        "pages": p.pages.iter().map(|k| page_dump(&k.key, Some(k), frame)).collect::<Vec<_>>(),
        "browserPopups": threadbear_web::popup_runtime_dump(),
        "left": p.left,
        "covered": p.covered,
        // Why a page couldn't be made, by its key.
        "failed": p.failed,
        "localPage": LOCAL_PAGE.with(|l| l.borrow().clone()),
        "edits": EDITS.with(|e| e.borrow().clone()),
    })
}

/// The pane's `web`, for a page panel that's showing: what it shows (a page,
/// the runtime's question, why it can't, or a note), its bar's buttons, and
/// for the Convex panel its header and state.
pub(crate) fn fill_pane_dump(
    pane: &mut serde_json::Map<String, Value>,
    thread: &ThreadSummary,
    id: &str,
    cx: &App,
) {
    let Some(panel) = thread
        .panels()
        .into_iter()
        .find(|p| p.id == id && p.kind == "url")
    else {
        return;
    };
    let Some(panels) = panels(cx) else { return };
    let p = panels.read(cx);
    let runtime = web_runtime::runtime(cx).map(|r| r.read(cx));
    let ready = runtime.is_some_and(|r| r.state == State::Ready && r.engine == Engine::Running);
    let blocked = match runtime {
        _ if ready => None,
        Some(r) if r.asks() => Some(("prompt", String::new())),
        Some(r) if r.state == State::Ready => Some((
            "starting",
            match &r.engine {
                Engine::Failed(why) => format!("The web runtime didn't start: {why}"),
                _ => "Starting the web runtime…".into(),
            },
        )),
        Some(r) if r.state == State::Unavailable => Some((
            "note",
            "There's no web runtime for this system yet, so this page opens in your browser."
                .into(),
        )),
        _ => Some((
            "note",
            "This page shows here once the web runtime is installed (Settings > Advanced).".into(),
        )),
    };
    let mut web = serde_json::Map::new();
    let page_key;
    let mut buttons: Vec<String> = Vec::new();
    if let Some(configured) = &panel.convex {
        let selected = p.selected(configured);
        page_key = format!("convex:{selected}");
        let state = p.convex.get(&format!("{}/{}", thread.id, panel.id));
        let choices = state.map(|s| s.choices.clone()).unwrap_or_default();
        let shows = match (blocked.as_ref(), state) {
            (Some((what, _)), _) => (*what).to_owned(),
            (None, None) => "finding".into(),
            (None, Some(s)) if s.key.as_ref().is_some_and(|k| k.deployment == selected) => {
                if p.page(&page_key).is_some() {
                    "page".into()
                } else {
                    "loading".into()
                }
            }
            (None, Some(s)) if s.sign_in.as_ref().is_some_and(|l| l.state == "waiting") => {
                "signingIn".into()
            }
            (None, Some(s)) if s.failure.is_some() => "failed".into(),
            (None, Some(s)) if s.loading_choices => "finding".into(),
            _ => "gettingKey".into(),
        };
        web.insert("shows".into(), json!(shows));
        web.insert(
            "convex".into(),
            json!({
                "project": configured.project,
                "label": convex::label(&choices, &selected),
                "deployment": selected,
                "choices": choices.iter().map(|c| format!("{} · {}", c.label, c.deployment)).collect::<Vec<_>>(),
                "note": state.and_then(|s| s.note.clone()),
                "failure": state.and_then(|s| s.failure.as_ref().map(|f| f.0.clone())),
                "code": state.and_then(|s| s.sign_in.as_ref().and_then(|l| l.code.clone())),
                "signInFailure": state.and_then(|s| s.sign_in_failure.clone()),
                "menuOpen": state.is_some_and(|s| s.menu_open),
            }),
        );
        if ready {
            buttons.push(format!(
                "Make a new deploy key for {selected}, if the old one was revoked"
            ));
            buttons.push("Reload panel".into());
        }
        if convex::browser_url(&selected).is_some() {
            buttons.push(format!("Open {selected} in browser"));
        }
    } else {
        let url = panel.url.clone().unwrap_or_default();
        page_key = url.clone();
        web.insert("url".into(), json!(url));
        let shows = match blocked.as_ref() {
            _ if url.trim().is_empty() || !loads_in_panel(&url) => "note".to_owned(),
            Some((what, _)) => (*what).to_owned(),
            None if p.failed.contains_key(&url) => "failed".into(),
            None if p.page(&url).is_some() => "page".into(),
            None => "loading".into(),
        };
        web.insert("shows".into(), json!(shows));
        if let Some(page) = p.page(&url) {
            if page.can_go_back() {
                buttons.push("Back".into());
            }
            // The pins' button, as the bar draws it (panel_pins.rs).
            buttons.push(if crate::panel_pins::active(&url) {
                "Send these notes to the message box".into()
            } else {
                "Pin notes on the page for the agent".into()
            });
            buttons.push("Reload the panel's own page".into());
        }
        buttons.push("Open in browser".into());
    }
    if let Some((_, why)) = blocked.filter(|(_, why)| !why.is_empty()) {
        web.insert("note".into(), json!(why));
    }
    if let Some(why) = p.failed.get(&page_key) {
        web.insert(
            "note".into(),
            json!(format!("Couldn't show this page: {why}")),
        );
    }
    web.insert("buttons".into(), json!(buttons));
    let kept = p.pages.iter().find(|k| k.key == page_key);
    if kept.is_some() {
        web.insert("page".into(), page_dump(&page_key, kept, frame_now()));
    }
    pane.insert("web".into(), Value::Object(web));
}

// ---------------------------------------------------------------- automation

/// `{"cmd":"webPanel","do":"eval"|"click"|"pointer"|"drop"|"focus"|"wait"|"choose"|"inspect-route"|"owned-download", "key"?, "js"?, "selector"?, "times"?, "file"?, "title"?, "deployment"?, "case"?, "bytes"?, "wait"?}`:
/// a script's way into a panel's page, the one shown last unless `key` names
/// another. `eval` runs `js` in the page and answers its value; `click`
/// clicks the element `selector` finds with a person's gesture behind it
/// (DevTools' `userGesture`, which is what decides whether a link leaves the
/// panel; `times` clicks again straight after); `pointer` sends a click or drag
/// in CSS viewport points; `drop` drops the file at
/// `file` on it as the Finder
/// would; `focus` gives the page
/// the keyboard, as a click in it does; `wait` waits until it's done loading
/// (and has `title`, if given). Each answers the page's dump. `choose` picks
/// `deployment` in the Convex panel that offers it. `inspect-route` answers
/// whether the human inspector menu would accept this exact `key`, without
/// opening the inspector or taking focus. `site-data-route` answers the same
/// read-only eligibility/busy question for the person's site-data reset.
#[cfg(all(feature = "automation", target_os = "macos"))]
fn permission_os_media(value: Option<&Value>) -> threadbear_web::OsMedia {
    let status = |name: &str| match value.and_then(|v| v.get(name)).and_then(Value::as_str) {
        Some("authorized") => threadbear_web::OsAuthorization::Authorized,
        Some("denied") => threadbear_web::OsAuthorization::Denied,
        Some("restricted") => threadbear_web::OsAuthorization::Restricted,
        Some("not-determined") => threadbear_web::OsAuthorization::NotDetermined,
        Some("not-required") => threadbear_web::OsAuthorization::NotRequired,
        _ => threadbear_web::OsAuthorization::Unavailable,
    };
    threadbear_web::OsMedia {
        camera: status("camera"),
        microphone: status("microphone"),
    }
}

#[cfg(feature = "automation")]
pub(crate) async fn automation(cmd: &Value, cx: &mut AsyncApp) -> Result<Value, String> {
    let wait = Duration::from_secs_f64(cmd["wait"].as_f64().unwrap_or(10.));
    let since = std::time::Instant::now();
    // `site-data-route`: whether the person's site-data reset would accept
    // this exact page key, and whether one confirmation/command is already in
    // flight. It only reads the same plan; it never opens a dialog, claims a
    // token or sends a clear.
    #[cfg(target_os = "macos")]
    if cmd["do"] == "site-data-route" {
        let key = cmd["key"]
            .as_str()
            .ok_or("site-data-route needs a page key")?;
        return cx.update(|cx| {
            let Some((thread, id)) = key
                .strip_prefix("browser:")
                .and_then(|rest| rest.rsplit_once(':'))
            else {
                return Ok(json!({
                    "available": false,
                    "reason": site_data::Refusal::NotBrowserPage.name(),
                }));
            };
            let busy = panels(cx).is_some_and(|panels| panels.read(cx).site_data_busy(thread, id));
            match site_data_plan_for(thread, id, cx) {
                Ok(plan) => Ok(json!({
                    "available": true,
                    "busy": busy,
                    "origin": plan.origin().as_str(),
                    "profile": plan.profile_label(),
                })),
                Err(reason) => Ok(json!({
                    "available": false,
                    "busy": busy,
                    "reason": reason.name(),
                })),
            }
        });
    }
    // `inspect-route`: whether the human inspector menu would be enabled for
    // this exact page key. It never opens the inspector, makes a window or
    // takes focus, so the specs can prove the route without a real screen.
    if cmd["do"] == "inspect-route" {
        let key = cmd["key"]
            .as_str()
            .ok_or("inspect-route needs a page key")?;
        return cx.update(|cx| {
            let Some((thread, id)) = key
                .strip_prefix("browser:")
                .and_then(|rest| rest.rsplit_once(':'))
            else {
                return Ok(json!({
                    "inspectable": false,
                    "reason": browser_inspector::Refusal::NotBrowserPage.name(),
                }));
            };
            match browser_inspector_route(thread, id, cx) {
                Ok(()) => Ok(json!({ "inspectable": true })),
                Err(reason) => Ok(json!({
                    "inspectable": false,
                    "reason": reason.name(),
                })),
            }
        });
    }
    // `auth-answer`: the automation-only last seam for SEC-02. It is a
    // scripted-build fixture only: the launcher's token and synthetic
    // credentials must match, the origin must be the exact loopback fixture,
    // and the ordinary selected-page answer path still checks the request,
    // page, document, profile, origin and generation. No product Browser
    // tool reaches this command.
    #[cfg(all(feature = "automation", target_os = "macos"))]
    if cmd["do"] == "auth-answer" {
        let Some(fixture) = threadbear_web::fixture_identity() else {
            return Err("auth-answer is unavailable outside the signed fixture launcher".into());
        };
        let token = cmd["fixtureToken"]
            .as_str()
            .ok_or("auth-answer needs the fixture token")?;
        if token != fixture.token.as_str() {
            return Err("auth-answer is not from this fixture launcher".into());
        }
        let key = cmd["key"].as_str().ok_or("auth-answer needs a page key")?;
        let (thread, tab) = key
            .strip_prefix("browser:")
            .and_then(|rest| rest.rsplit_once(':'))
            .ok_or("auth-answer needs a Browser page key")?;
        let id = cmd["id"]
            .as_u64()
            .ok_or("auth-answer needs the request id")?;
        let choice = cmd["choice"].as_str().ok_or("auth-answer needs choice")?;
        let (username, password) = match choice {
            "cancel" => (None, None),
            "accept" => (
                Some(
                    cmd["username"]
                        .as_str()
                        .ok_or("auth-answer accept needs a username")?
                        .to_owned(),
                ),
                Some(
                    cmd["password"]
                        .as_str()
                        .ok_or("auth-answer accept needs a password")?
                        .to_owned(),
                ),
            ),
            _ => return Err("auth-answer choice is accept or cancel".into()),
        };
        if let (Some(username), Some(password)) = (&username, &password) {
            if username != &fixture.user || password != &fixture.password {
                return Err("auth-answer only accepts the fixture's synthetic credentials".into());
            }
        }
        let answer = match (username, password) {
            (Some(username), Some(password)) => {
                threadbear_web::AuthAnswer::accept(username, password)
            }
            _ => threadbear_web::AuthAnswer::Cancel,
        };
        return cx.update(|cx| {
            if browser_selected(thread, cx).as_deref() != Some(tab) {
                return Err("auth-answer is not the selected Browser tab".to_owned());
            }
            let page = browser_tab_page(thread, tab, cx).ok_or("auth-answer has no page")?;
            let request = page
                .auth_request()
                .ok_or("auth-answer has no pending request")?;
            if request.id != id {
                return Err("auth-answer request id changed".to_owned());
            }
            if request.scheme != "basic"
                || !threadbear_web::is_local_fixture_origin_url(&request.origin)
                || request.origin != fixture.origin
            {
                return Err("auth-answer is only for the exact local Basic fixture".to_owned());
            }
            let selected = browser_auth::selected_context(page.as_ref(), 0)
                .ok_or("auth-answer has no selected context")?;
            if selected.origin != request.origin {
                return Err("auth-answer selected origin changed".to_owned());
            }
            let answered = page.answer_auth(id, answer, &selected);
            Ok(json!({ "answered": answered }))
        });
    }
    // `permission-answer`: the automation-only last seam for SEC-04. It
    // supplies the known OS decision and calls the same selected-page answer
    // path as the bar. The page still checks the selected tab, exact request,
    // document, profile, origin and generation; it cannot bypass them.
    #[cfg(target_os = "macos")]
    if cmd["do"] == "permission-answer" {
        let key = cmd["key"]
            .as_str()
            .ok_or("permission-answer needs a page key")?;
        let (thread, tab) = key
            .strip_prefix("browser:")
            .and_then(|rest| rest.rsplit_once(':'))
            .ok_or("permission-answer needs a Browser page key")?;
        let id = cmd["id"]
            .as_u64()
            .ok_or("permission-answer needs the request id")?;
        let choice = match cmd["choice"]
            .as_str()
            .ok_or("permission-answer needs choice")?
        {
            "allow" => threadbear_web::PermissionChoice::Allow,
            "block" => threadbear_web::PermissionChoice::Block,
            _ => return Err("permission-answer choice is allow or block".into()),
        };
        let os_media = permission_os_media(cmd.get("os"));
        return cx.update(|cx| {
            if browser_selected(thread, cx).as_deref() != Some(tab) {
                return Err("permission-answer is not the selected Browser tab".to_owned());
            }
            let page = browser_tab_page(thread, tab, cx).ok_or("permission-answer has no page")?;
            let request = page
                .permission_request()
                .ok_or("permission-answer has no pending request")?;
            if request.id != id {
                return Err("permission-answer request id changed".to_owned());
            }
            let selected = browser_permission::selected_context(page.as_ref(), 0)
                .ok_or("permission-answer has no selected context")?;
            let answered = page.answer_permission(id, choice, &selected, os_media);
            Ok(json!({ "answered": answered }))
        });
    }
    // `choose`: a pick from a Convex panel's deployment menu, which is a
    // native menu a script can't reach.
    if cmd["do"] == "choose" {
        let deployment = cmd["deployment"]
            .as_str()
            .ok_or("choose needs deployment")?
            .to_owned();
        return cx.update(|cx| {
            let panels = panels(cx).ok_or("no web panels")?;
            panels.update(cx, |p, cx| {
                let configured = p
                    .convex
                    .values()
                    .find(|s| s.choices.iter().any(|c| c.deployment == deployment))
                    .map(|s| s.configured.clone())
                    .ok_or(format!("no Convex panel offers {deployment}"))?;
                p.select(&configured, &deployment, cx);
                Ok(json!({ "chosen": deployment }))
            })
        });
    }
    #[cfg(all(feature = "automation", target_os = "macos"))]
    if cmd["do"] == "picture-in-picture" {
        // This is the bounded picture sample, not the permission-answer seam
        // below and not the existing viewport pixel probe. It reads only the
        // selected exact Browser page and never grants or answers a permission.
        let key = cmd["key"]
            .as_str()
            .ok_or("picture-in-picture needs a browser page key")?;
        let (thread, tab) = key
            .strip_prefix("browser:")
            .and_then(|rest| rest.rsplit_once(':'))
            .ok_or("picture-in-picture needs a browser page key")?;
        let operation = cmd["operation"].as_str().unwrap_or("status");
        return match operation {
            "route" => {
                Ok(cx.update(
                    |cx| match browser_picture_in_picture_state(thread, tab, cx) {
                        Ok(()) => json!({ "available": true }),
                        Err(reason) => json!({ "available": false, "reason": reason.said() }),
                    },
                ))
            }
            "sample" => {
                cx.update(|cx| browser_picture_in_picture_state(thread, tab, cx))
                    .map_err(|reason| reason.said().to_owned())?;
                let (page, control) = cx
                    .update(|cx| {
                        Some((
                            browser_tab_page(thread, tab, cx)?,
                            browser_tab(thread, tab, cx)?.control,
                        ))
                    })
                    .ok_or("that Browser page is unavailable")?;
                let sample = crate::browser_direct::picture_in_picture::sample(
                    thread,
                    tab,
                    page.as_ref(),
                    &control,
                    cx,
                )
                .await
                .map_err(|reason| reason.said().to_owned())?;
                Ok(json!({
                    "format": "jpeg",
                    "width": sample.width,
                    "height": sample.height,
                    "bytes": sample.bytes,
                    "quality": sample.quality,
                }))
            }
            "close" => Ok(json!({
                "closed": cx.update(|cx| {
                    crate::browser_direct::picture_in_picture::close(thread, tab, cx)
                }),
            })),
            "status" => Ok(
                crate::browser_direct::picture_in_picture::status(thread, tab)
                    .map(picture_in_picture_json)
                    .unwrap_or(Value::Null),
            ),
            _ => Err("picture-in-picture needs route, sample, close or status".into()),
        };
    }
    #[cfg(all(feature = "automation", target_os = "macos"))]
    if cmd["do"] == "file-probe" {
        return file_probe::dispatch(cmd, cx).await;
    }
    let find = |cx: &mut AsyncApp| -> Option<(String, Rc<PanelPage>)> {
        cx.update(|cx| {
            let panels = panels(cx)?;
            let p = panels.read(cx);
            let kept = match cmd["key"].as_str() {
                Some(key) => p.pages.iter().find(|k| k.key == key),
                None => p.pages.iter().max_by_key(|k| k.drawn.get().0),
            }?;
            Some((kept.key.clone(), kept.page.clone()))
        })
    };
    // The page may still be on its way (made just after the frame that asked for it).
    let (key, page) = loop {
        if let Some(found) = find(cx) {
            break found;
        }
        if since.elapsed() > wait {
            return Err("there's no panel page".into());
        }
        cx.background_executor()
            .timer(Duration::from_millis(100))
            .await;
    };
    #[cfg(all(feature = "automation", target_os = "macos"))]
    if cmd["do"] == "owned-download" {
        let case = cmd["case"]
            .as_str()
            .ok_or("owned-download needs a fixture case")?;
        let bytes = cmd["bytes"]
            .as_u64()
            .filter(|bytes| (1..=4096).contains(bytes))
            .ok_or("owned-download needs a bounded byte count")?;
        let root = cx.update(|cx| {
            let runtime = web_runtime::runtime(cx).ok_or("the web runtime is unavailable")?;
            runtime
                .read(cx)
                .layout
                .as_ref()
                .map(|layout| layout.root.join("owned-download-fixture"))
                .ok_or_else(|| "the web runtime has no temporary root".to_owned())
        })?;
        cx.update(|_| page.fixture_download_start(case, bytes, &root))?;
        if case == "navigation" || case == "close" {
            // Let the loopback receiver see the slow request before the
            // fixture's document/close cancellation wins.
            cx.background_executor()
                .timer(Duration::from_millis(250))
                .await;
            if case == "navigation" {
                return cx.update(|_| page.fixture_download_navigate());
            }
            return cx.update(|_| page.fixture_download_close());
        }
        loop {
            let reply = cx.update(|_| page.fixture_download_poll())?;
            if reply["status"] != "active" {
                return Ok(reply);
            }
            if since.elapsed() > wait {
                return cx.update(|_| page.fixture_download_cancel("expired"));
            }
            cx.background_executor()
                .timer(Duration::from_millis(50))
                .await;
        }
    }

    #[cfg(all(feature = "automation", target_os = "macos"))]
    if cmd["do"] == "file-choose" {
        let (thread, tab) = key
            .strip_prefix("browser:")
            .and_then(|rest| rest.rsplit_once(':'))
            .ok_or("file-choose needs a Browser page")?;
        return browser_file::fixture_choose(thread, tab, cx)
            .await
            .map(|()| json!({ "chosen": "fixture.txt" }));
    }
    match cmd["do"].as_str().unwrap_or("") {
        "eval" => {
            let js = cmd["js"].as_str().ok_or("eval needs js")?;
            let answer = page
                .devtools(
                    "Runtime.evaluate",
                    json!({ "expression": js, "returnByValue": true, "awaitPromise": true }),
                )
                .await
                .map_err(|_| "the page went away".to_owned())??;
            if let Some(why) = answer.get("exceptionDetails") {
                return Err(format!(
                    "the script threw: {}",
                    why["exception"]["description"]
                        .as_str()
                        .or(why["text"].as_str())
                        .unwrap_or("?")
                ));
            }
            return Ok(
                json!({ "value": answer["result"]["value"], "page": cx.update(|cx| dump_page(&key, cx)) }),
            );
        }
        "sample" => {
            use image::GenericImageView as _;
            let x = cmd["x"].as_f64().ok_or("sample needs x")?;
            let y = cmd["y"].as_f64().ok_or("sample needs y")?;
            let width = cmd["width"].as_f64().ok_or("sample needs viewport width")?;
            let height = cmd["height"]
                .as_f64()
                .ok_or("sample needs viewport height")?;
            if !(0. ..width).contains(&x) || !(0. ..height).contains(&y) {
                return Err("sample must be inside the viewport".into());
            }
            let result = page
                .devtools(
                    "Page.captureScreenshot",
                    json!({"format":"png","captureBeyondViewport":false}),
                )
                .await
                .map_err(|_| "the page went away".to_owned())??;
            let bytes = result["data"]
                .as_str()
                .and_then(threadbear_core::folders::base64_decode)
                .ok_or("sample got no image")?;
            let image = image::load_from_memory_with_format(&bytes, image::ImageFormat::Png)
                .map_err(|error| error.to_string())?;
            let scale_x = f64::from(image.width()) / width;
            let scale_y = f64::from(image.height()) / height;
            let pixel = image.get_pixel((x * scale_x) as u32, (y * scale_y) as u32);
            return Ok(json!({"pixel": pixel.0, "scaleX": scale_x, "scaleY": scale_y}));
        }
        "pointer" => {
            let x = cmd["x"].as_f64().ok_or("pointer needs x")?;
            let y = cmd["y"].as_f64().ok_or("pointer needs y")?;
            let to_x = cmd["toX"].as_f64().unwrap_or(x);
            let to_y = cmd["toY"].as_f64().unwrap_or(y);
            for (kind, at_x, at_y, button, buttons) in [
                ("mouseMoved", x, y, "none", 0),
                ("mousePressed", x, y, "left", 1),
                ("mouseMoved", to_x, to_y, "none", 1),
                ("mouseReleased", to_x, to_y, "left", 0),
            ] {
                page.devtools(
                    "Input.dispatchMouseEvent",
                    json!({
                        "type": kind, "x": at_x, "y": at_y, "button": button, "buttons": buttons,
                        "clickCount": i32::from(button == "left"),
                    }),
                )
                .await
                .map_err(|_| "the page went away".to_owned())??;
            }
        }
        "click" => {
            let selector = cmd["selector"].as_str().ok_or("click needs selector")?;
            // The element's own click, run with a person's gesture behind it
            // (DevTools' `userGesture`), which is what the panel's rules go
            // by. Mouse events posted through DevTools' Input domain went
            // missing now and then on a busy check host (no new window was
            // even asked for), and a gesture is all they'd add.
            let click = format!(
                "(() => {{ const e = document.querySelector({}); if (!e) return false; e.scrollIntoView({{ block: 'center' }}); e.click(); return true; }})()",
                serde_json::to_string(selector).unwrap_or_default()
            );
            // `times`: clicks one straight after another, each a gesture of
            // its own, as fast as DevTools takes them.
            for _ in 0..cmd["times"].as_u64().unwrap_or(1).clamp(1, 10) {
                // Counted as a person's click in the page, as AppKit counts
                // a real one (LeaveGate).
                page.note_input();
                let done = page
                    .devtools(
                        "Runtime.evaluate",
                        json!({ "expression": click, "returnByValue": true, "userGesture": true }),
                    )
                    .await
                    .map_err(|_| "the page went away".to_owned())?;
                match done {
                    Ok(done) if done["result"]["value"] != json!(true) => {
                        return Err(format!("nothing in the page matches {selector}"))
                    }
                    Ok(_) => {}
                    // The click took the page somewhere before DevTools could
                    // answer: it worked.
                    Err(why) if why.contains("navigated or closed") => {}
                    Err(why) => return Err(why),
                }
            }
        }
        // A file from the Finder dropped on the page at (`x`, `y`), through
        // DevTools' Input domain as a real drop is delivered: `file` is its path.
        "drop" => {
            let file = cmd["file"].as_str().ok_or("drop needs file")?;
            let (x, y) = (
                cmd["x"].as_f64().unwrap_or(60.),
                cmd["y"].as_f64().unwrap_or(60.),
            );
            // Copy, link or move, as the Finder offers.
            let data = json!({ "items": [], "files": [file], "dragOperationsMask": 1 | 2 | 16 });
            for kind in ["dragEnter", "dragOver", "drop"] {
                page.devtools(
                    "Input.dispatchDragEvent",
                    json!({ "type": kind, "x": x, "y": y, "data": data }),
                )
                .await
                .map_err(|_| "the page went away".to_owned())??;
            }
        }
        // The keyboard, as a click in the page gives it. A scripted app's
        // window is never in front, so Chromium would take the page as
        // unfocused, as a page in a window behind others is, and leave
        // Select All and the like undone: it's told to act as a page in the
        // front window does.
        "native-focus" => {
            return Ok(json!({"accepted": page.try_native_focus()}));
        }
        "focus" => {
            page.focus();
            page.devtools(
                "Emulation.setFocusEmulationEnabled",
                json!({ "enabled": true }),
            )
            .await
            .map_err(|_| "the page went away".to_owned())??;
        }
        "wait" => {
            let title = cmd["title"].as_str();
            loop {
                let done = !page.loading() && title.is_none_or(|t| page.title() == t);
                if done {
                    break;
                }
                if since.elapsed() > wait {
                    return Err(format!(
                        "the page didn't finish (title {:?}, loading {})",
                        page.title(),
                        page.loading()
                    ));
                }
                cx.background_executor()
                    .timer(Duration::from_millis(100))
                    .await;
            }
        }
        other => {
            return Err(format!(
                "do must be eval, click, drop, focus, wait or choose, not {other:?}"
            ))
        }
    }
    Ok(cx.update(|cx| dump_page(&key, cx)))
}

/// Swift's `convex` command, using the same validated list and selection
/// model as the deployment menu, even before a page has been made.
#[cfg(feature = "automation")]
pub(crate) async fn convex_command(
    app: &WeakEntity<Threadbear>,
    cmd: &Value,
    cx: &mut AsyncApp,
) -> Result<Value, String> {
    let (thread, panel, configured, client) = app
        .read_with(cx, |app, _| {
            let thread = app.open_thread()?;
            let panel = thread.panels().into_iter().find(|p| p.convex.is_some())?;
            Some((
                thread.id.clone(),
                panel.id.clone(),
                panel.convex?,
                app.client.clone(),
            ))
        })
        .map_err(|e| e.to_string())?
        .ok_or("no Convex cloud panel")?;
    if let Some(deployment) = cmd["deployment"].as_str() {
        let answer = crate::call(
            client,
            "panels.convexDeployments",
            json!({ "threadId": thread, "panelId": panel }),
        )
        .await
        .map_err(|e| e.message)?;
        let listed: convex::Choices = serde_json::from_value(answer).map_err(|e| e.to_string())?;
        let choices = convex::with_configured(listed.deployments, &configured);
        if !choices.iter().any(|c| c.deployment == deployment) {
            return Err("unknown deployment".into());
        }
        cx.update(|cx| {
            let panels = panels(cx).ok_or("no web panels")?;
            panels.update(cx, |p, cx| p.select(&configured, deployment, cx));
            Ok::<_, String>(())
        })?;
    }
    cx.update(|cx| {
        let panels = panels(cx).ok_or("no web panels")?;
        let selected = panels.read(cx).selected(&configured);
        Ok(json!(format!(
            "ok {selected} browser={}",
            convex::browser_url(&selected).unwrap_or_else(|| "none".into())
        )))
    })
}

#[cfg(feature = "automation")]
fn dump_page(key: &str, cx: &App) -> Value {
    let Some(panels) = panels(cx) else {
        return Value::Null;
    };
    let p = panels.read(cx);
    page_dump(key, p.pages.iter().find(|k| k.key == key), frame_now())
}

#[cfg(test)]
mod preview_tests {
    use super::{earlier_preview, preview_key};

    #[test]
    fn opening_a_local_page_again_lets_go_of_its_earlier_openings() {
        let now = preview_key("/r/a:b.html", Some("d1"), 3);
        assert!(earlier_preview(&now, &preview_key("/r/a:b.html", None, 2)));
        assert!(earlier_preview(
            &now,
            &preview_key("/r/a:b.html", Some("d1"), 1)
        ));
        assert!(!earlier_preview(&now, &now));
        assert!(!earlier_preview(&now, &preview_key("/r/a.html", None, 2)));
        assert!(!earlier_preview(&now, "live:2:d1:/r/a:b.html"));
        assert!(!earlier_preview(&now, "/r/a:b.html"));
        assert_eq!(super::preview_file(&now), Some("/r/a:b.html"));
        assert_eq!(super::preview_file("live:2:d1:/r/a.html"), None);
    }
}

#[cfg(test)]
mod keyboard_tests {
    #[test]
    fn a_hidden_or_dropped_page_returns_native_keys_but_a_visible_page_keeps_them() {
        use threadbear_web::KeyboardHolder;
        for holder in [
            KeyboardHolder::HiddenPage,
            KeyboardHolder::Window,
            KeyboardHolder::Other,
        ] {
            assert!(super::reclaim_keyboard(holder));
        }
        for holder in [KeyboardHolder::App, KeyboardHolder::Page] {
            assert!(!super::reclaim_keyboard(holder));
        }
    }
}

#[cfg(all(test, target_os = "macos"))]
mod browser_privacy_tests {
    use super::{BrowserFileHostSlot, BrowserTab};
    use std::rc::Rc;
    use threadbear_core::browser_data::ProfileId;

    fn tab(isolated: bool, named: bool, agent_ephemeral: bool) -> BrowserTab {
        BrowserTab {
            id: "tab-test".to_owned(),
            url: "https://fixture.test/".to_owned(),
            control: Rc::default(),
            isolated,
            agent_ephemeral,
            profile: named.then(|| {
                ProfileId::parse("work")
                    .unwrap_or_else(|error| panic!("fixture profile id parses: {error:?}"))
            }),
            binding: None,
            file_host: BrowserFileHostSlot::new("thread-test", "tab-test"),
        }
    }

    #[test]
    fn only_the_human_persistent_ordinary_tab_is_private_from_agents() {
        assert!(tab(false, false, false).agent_private());
        assert!(!tab(false, false, true).agent_private());
        assert!(!tab(true, false, false).agent_private());
        assert!(!tab(false, true, false).agent_private());
    }
}

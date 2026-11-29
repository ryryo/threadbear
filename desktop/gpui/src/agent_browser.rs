// The Browser pane: the pages a thread's agents are using through BrowserBear,
// in the agents' own browser (Helium, in real windows behind Mike's) or in his
// own Chrome profiles. A port of the Swift app's AgentBrowserPanel.swift,
// BrowserBearPipe.swift and BrowserBear.swift (docs/protocol/panels.md, "The Browser
// panel"). Each row has a still of the page and Show window, which brings the
// real window forward. Nothing is streamed or drawn live here: Mike disliked
// the page drawn inside Threadbear (6 Nov 2026), so since 8 Nov he uses a page
// in its own window and the pane only says what's open. So there's no web
// view, and nothing here reaches a page: BrowserBear does what it's asked
// about pages its threads own, over its private socket.
//
// Also the sign-in handoff: a web link Mike clicks first asks BrowserBear to
// hand over an agent's tab already on that page (`handoff`), so the agent's
// waiting tab comes to him instead of a second one opening in his browser
// (the Qantas sign-in, 30 Oct). open_gate.rs calls it.
use crate::highlights::{icon, palette, tipped_as, with_scroll_bar, SidePane};
use crate::push_button::PushButton;
use crate::spinner::Spinner;
use crate::style::{self, px};
use crate::web_panels::tab_lifetime::{self, SavedTab};
use futures::channel::oneshot;
use futures::StreamExt as _;
use gpui_kit::component::button::Button;
use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::component::menu::{DropdownMenu as _, PopupMenu, PopupMenuItem};
use gpui_kit::component::{h_flex, v_flex, Disableable as _, Selectable as _, Sizable as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::{json, Value};
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};
use threadbear_core::browserbear::{self as bear, AgentTab};
use threadbear_core::find as core_find;
use threadbear_core::inbox::ThreadSummary;
use threadbear_core::tr;

pub(crate) use threadbear_core::browserbear::PANEL_ID as BROWSER;

/// How often tabs.json and the profiles' pages are looked at: a second's lag
/// is fine, it's for which pages a thread has and what the agent's doing.
const POLL: Duration = Duration::from_millis(750);
/// A row's still is asked for this often while it's on show; BrowserBear
/// decides how fresh it can be.
const STILL_EVERY: Duration = Duration::from_secs(3);
/// A button's request is given up on after this, and the button comes back.
const ANSWER_WITHIN: Duration = Duration::from_secs(45);
const STILL_WIDTH: f32 = 104.;
/// The pages the History view keeps for a thread, newest last.
const HISTORY_LIMIT: usize = 40;
/// Closed tabs a thread can reopen, newest last.
const CLOSED_LIMIT: usize = 10;

/// BrowserBear's folder, worked out once (`bear::home`): none for a scripted
/// app without `BROWSERBEAR_HOME`, so specs and dev-apps never reach the real one.
static HOME: LazyLock<Option<PathBuf>> = LazyLock::new(|| {
    let env = std::env::var("BROWSERBEAR_HOME").ok();
    bear::home(
        env.as_deref(),
        Path::new(&crate::files::home_dir()),
        scripted(),
    )
});

/// Started by a script (the specs, an agent's dev-app): whatever the build,
/// as dev-app can run one made without the automation feature
/// (`installed::launch` reads the same marker).
fn scripted() -> bool {
    std::env::var_os("THREADBEAR_AUTOMATION").is_some()
}

/// BrowserBear's socket, when it's there.
fn socket() -> Option<PathBuf> {
    HOME.as_deref().map(bear::socket).filter(|s| s.exists())
}

/// tabs.json's bytes and what they say, when they differ from `last`. Only a
/// plain file, opened so a pipe put there can't hold the read, and only its
/// first `MAX_TABS_FILE` bytes: a bigger one is passed over.
fn read_tabs(
    file: &Path,
    last: Option<Arc<Vec<u8>>>,
) -> Option<(Arc<Vec<u8>>, Option<bear::AgentState>)> {
    use std::io::Read as _;
    let mut open = std::fs::OpenOptions::new();
    open.read(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::custom_flags(&mut open, libc::O_NONBLOCK);
    let handle = open.open(file).ok()?;
    if !handle.metadata().ok()?.is_file() {
        return None;
    }
    let mut bytes = vec![];
    handle
        .take(bear::MAX_TABS_FILE + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() as u64 > bear::MAX_TABS_FILE || last.as_deref() == Some(&bytes) {
        return None;
    }
    let state = bear::agent_state(&bytes);
    Some((Arc::new(bytes), state))
}

// ---------------------------------------------------------------- the handoff

/// The longest a clicked link waits on BrowserBear, all told.
const HANDOFF_WITHIN: Duration = Duration::from_secs(4);

/// Asks BrowserBear to bring an agent's tab already on `url` to Mike (into his
/// window, in front). True only when it says it did; false straight away
/// without BrowserBear, and after 4 s at most when it doesn't answer: a tab an
/// agent opened is found at once, but ruling one out means listing Chrome's
/// tabs, which takes seconds while BrowserBear's extension wakes up (2 s was
/// too short, 30 Oct). Blocking: run it off the main thread.
pub(crate) fn handoff(url: &str) -> bool {
    if !bear::handoff_candidate(url) {
        return false;
    }
    let Some(path) = socket() else { return false };
    let line = bear::request_line(1, "handoff", json!({ "tab": url }), None);
    // On a thread of its own, so a connect that hangs (a full accept queue)
    // can't hold the link past the deadline. A connect can't be called off,
    // so a few may be under way at once (links clicked close together each
    // get theirs), and past that the link just opens in the browser: stuck
    // threads never pile up.
    use std::sync::atomic::{AtomicUsize, Ordering};
    static ASKING: AtomicUsize = AtomicUsize::new(0);
    const AT_ONCE: usize = 4;
    if ASKING.fetch_add(1, Ordering::SeqCst) >= AT_ONCE {
        ASKING.fetch_sub(1, Ordering::SeqCst);
        return false;
    }
    let (tx, rx) = std::sync::mpsc::channel();
    let deadline = Instant::now() + HANDOFF_WITHIN;
    let started = std::thread::Builder::new()
        .name("browserbear-handoff".into())
        .spawn(move || {
            let _ = tx.send(one_request(&path, &line, deadline));
            ASKING.fetch_sub(1, Ordering::SeqCst);
        });
    if started.is_err() {
        ASKING.fetch_sub(1, Ordering::SeqCst);
        return false;
    }
    let Ok(Some(reply)) = rx.recv_timeout(HANDOFF_WITHIN) else {
        return false;
    };
    bear::handed_off(&reply, 1)
}

/// Whether a link should ask BrowserBear before it opens.
pub(crate) fn may_hand_off(url: &str) -> bool {
    bear::handoff_candidate(url) && socket().is_some()
}

/// One line out and one back on a connection of its own, by `deadline`.
#[cfg(unix)]
fn one_request(path: &Path, line: &[u8], deadline: Instant) -> Option<Vec<u8>> {
    use std::io::{Read as _, Write as _};
    let left = || {
        deadline
            .checked_duration_since(Instant::now())
            .filter(|d| !d.is_zero())
    };
    let mut stream = std::os::unix::net::UnixStream::connect(path).ok()?;
    stream.set_write_timeout(Some(left()?)).ok()?;
    stream.write_all(line).ok()?;
    let mut reply = vec![];
    let mut buffer = [0u8; 4096];
    while !reply.contains(&b'\n') {
        // What's left of the deadline each time, so a trickle can't stretch it.
        stream.set_read_timeout(Some(left()?)).ok()?;
        let n = stream.read(&mut buffer).ok()?;
        if n == 0 || reply.len() > 1 << 20 {
            return None;
        }
        reply.extend_from_slice(&buffer[..n]);
    }
    reply.truncate(
        reply
            .iter()
            .position(|b| *b == b'\n')
            .unwrap_or(reply.len()),
    );
    Some(reply)
}

#[cfg(not(unix))]
fn one_request(_path: &Path, _line: &[u8], _deadline: Instant) -> Option<Vec<u8>> {
    None
}

// ---------------------------------------------------------------- the pipe

type Answer = Result<Value, String>;

/// Requests waiting to be written at most: past it the other side isn't
/// reading, and a request is refused rather than queued.
const QUEUE: usize = 64;

/// BrowserBear's private Unix socket, kept open while the app runs, with
/// replies matched to requests by id (`BrowserBearPipe`). A thread connects
/// and writes, another reads, so nothing here ever waits on the main thread.
struct Pipe {
    writer: std::sync::mpsc::SyncSender<Vec<u8>>,
    waiting: Arc<Mutex<HashMap<u64, oneshot::Sender<Answer>>>>,
    /// Why it closed, once it has.
    dead: Arc<Mutex<Option<String>>>,
    next: u64,
    /// The connection, once the writer has made it, and whether the pipe
    /// has been dropped: one lock for both, so Drop and a connect finishing
    /// can't miss each other. Shutting it ends both threads whatever they're
    /// waiting on.
    #[cfg(unix)]
    stream: Arc<Mutex<Slot>>,
    /// Still connecting: no second pipe is started until this one's connect
    /// returns, as a connect can't be called off.
    connecting: Arc<std::sync::atomic::AtomicBool>,
}

#[cfg(unix)]
#[derive(Default)]
struct Slot {
    stream: Option<std::os::unix::net::UnixStream>,
    closed: bool,
}

impl Pipe {
    /// Starts connecting; requests queue meanwhile. A failure shows as `dead`.
    #[cfg(unix)]
    fn connect(path: PathBuf) -> Option<Pipe> {
        use std::io::{Read as _, Write as _};
        let waiting: Arc<Mutex<HashMap<u64, oneshot::Sender<Answer>>>> = Arc::default();
        let dead: Arc<Mutex<Option<String>>> = Arc::default();
        let stream: Arc<Mutex<Slot>> = Arc::default();
        let connecting = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let still_connecting = connecting.clone();
        let die = {
            let (waiting, dead) = (waiting.clone(), dead.clone());
            move |why: String| {
                let mut d = dead.lock().unwrap_or_else(|e| e.into_inner());
                if d.is_none() {
                    *d = Some(why.clone());
                }
                for (_, reply) in waiting.lock().unwrap_or_else(|e| e.into_inner()).drain() {
                    let _ = reply.send(Err(why.clone()));
                }
            }
        };
        let (writer, lines) = std::sync::mpsc::sync_channel::<Vec<u8>>(QUEUE);
        let (answers, shared, read_dead) = (waiting.clone(), stream.clone(), die.clone());
        std::thread::Builder::new()
            .name("browserbear-write".into())
            .spawn(move || {
                let connected = std::os::unix::net::UnixStream::connect(&path)
                    .and_then(|s| Ok((s.try_clone()?, s.try_clone()?, s)));
                still_connecting.store(false, std::sync::atomic::Ordering::SeqCst);
                let (mut writing, mut reader, kept) = match connected {
                    Ok(c) => c,
                    Err(e) => {
                        return die(threadbear_core::trf!(
                            "Couldn't reach BrowserBear: {error}",
                            error = e
                        ))
                    }
                };
                {
                    let mut slot = shared.lock().unwrap_or_else(|e| e.into_inner());
                    // Dropped while connecting: nothing queued goes.
                    if slot.closed {
                        let _ = kept.shutdown(std::net::Shutdown::Both);
                        return;
                    }
                    slot.stream = Some(kept);
                }
                let read = std::thread::Builder::new()
                    .name("browserbear-read".into())
                    .spawn(move || {
                        let die = read_dead;
                        let mut lines = bear::Lines::default();
                        let mut buffer = vec![0u8; 1 << 20];
                        loop {
                            let n =
                                match reader.read(&mut buffer) {
                                    Ok(0) => return die(
                                        "BrowserBear disconnected. Reopen the panel to reconnect."
                                            .into(),
                                    ),
                                    Ok(n) => n,
                                    Err(e) => return die(e.to_string()),
                                };
                            let got = match lines.push(&buffer[..n]) {
                                Ok(got) => got,
                                Err(why) => return die(why),
                            };
                            for line in got {
                                match bear::read_line(&line) {
                                    Some(bear::Line::Reply { id, answer }) => {
                                        if let Some(reply) = answers
                                            .lock()
                                            .unwrap_or_else(|e| e.into_inner())
                                            .remove(&id)
                                        {
                                            let _ = reply.send(answer);
                                        }
                                    }
                                    // Nothing the pane uses comes unasked.
                                    Some(bear::Line::Event(_)) => {}
                                    None => {
                                        return die(
                                            "BrowserBear sent an unreadable response.".into()
                                        )
                                    }
                                }
                            }
                        }
                    });
                if read.is_err() {
                    return die("Couldn't start reading BrowserBear's answers.".into());
                }
                for line in lines {
                    // A request queued before the pipe was dropped (one that
                    // timed out, say) is never sent after.
                    if shared.lock().unwrap_or_else(|e| e.into_inner()).closed {
                        break;
                    }
                    if let Err(e) = writing.write_all(&line) {
                        return die(e.to_string());
                    }
                }
                // The pipe's gone: end the reader too, if Drop didn't.
                if let Some(stream) = shared
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .stream
                    .take()
                {
                    let _ = stream.shutdown(std::net::Shutdown::Both);
                }
            })
            .ok()?;
        Some(Pipe {
            writer,
            waiting,
            dead,
            next: 1,
            stream,
            connecting,
        })
    }

    #[cfg(not(unix))]
    fn connect(_path: PathBuf) -> Option<Pipe> {
        None
    }

    fn dead(&self) -> Option<String> {
        self.dead.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// Sends one request; its answer comes on the receiver.
    fn request(
        &mut self,
        cmd: &str,
        args: Value,
        thread: Option<&str>,
    ) -> (u64, oneshot::Receiver<Answer>) {
        let (tx, rx) = oneshot::channel();
        let id = self.next;
        self.next += 1;
        if let Some(why) = self.dead() {
            let _ = tx.send(Err(why));
            return (id, rx);
        }
        self.waiting
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(id, tx);
        if self
            .writer
            .try_send(bear::request_line(id, cmd, args, thread))
            .is_err()
        {
            if let Some(tx) = self
                .waiting
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&id)
            {
                let _ = tx.send(Err(
                    "BrowserBear isn't keeping up. Try again in a moment.".into()
                ));
            }
        }
        (id, rx)
    }
}

impl Drop for Pipe {
    fn drop(&mut self) {
        // Ends the reader and a writer stuck writing; one still connecting
        // sees it's alone and stops.
        #[cfg(unix)]
        {
            let mut slot = self.stream.lock().unwrap_or_else(|e| e.into_inner());
            slot.closed = true;
            if let Some(stream) = slot.stream.take() {
                let _ = stream.shutdown(std::net::Shutdown::Both);
            }
        }
    }
}

/// An answer, or why there isn't one within `ANSWER_WITHIN`.
/// True with it when the time ran out.
async fn answer(rx: oneshot::Receiver<Answer>, cx: &AsyncApp) -> (Answer, bool) {
    use futures::future::{select, Either};
    let timer = cx.background_executor().timer(ANSWER_WITHIN);
    match select(rx, Box::pin(timer)).await {
        Either::Left((Ok(answer), _)) => (answer, false),
        Either::Left((Err(_), _)) => (
            Err("BrowserBear disconnected. Reopen the panel to reconnect.".into()),
            false,
        ),
        Either::Right(_) => (Err("BrowserBear didn't answer in time.".into()), true),
    }
}

// ---------------------------------------------------------------- the model

/// A page's still, as the pane last got it.
#[derive(Clone)]
pub(crate) struct Still {
    pub(crate) image: Arc<Image>,
    /// When BrowserBear took it, ms since 1970.
    pub(crate) at: Option<f64>,
}

/// Reads the agent host's tabs.json and asks BrowserBear for the pages in
/// Mike's own profiles (`AgentBrowserModel`). One for the app.
pub(crate) struct AgentBrowser {
    pub(crate) tabs: Vec<AgentTab>,
    agent_tabs: Vec<AgentTab>,
    profile_tabs: Vec<AgentTab>,
    port: i64,
    socket_there: bool,
    pub(crate) browser_name: String,
    pub(crate) error: Option<String>,
    request_error: Option<String>,
    /// Buttons waiting for BrowserBear's answer, by `pending_key`. It can
    /// take a while, as the browser has to do the thing.
    pub(crate) pending: HashSet<String>,
    /// The request each key waits on, so an old request's timeout can't
    /// clear a newer one's spinner.
    pending_requests: HashMap<String, u64>,
    next_request: u64,
    pipe: Option<Pipe>,
    /// Goes up with each new connection, so a late timeout drops only its own.
    pipe_serial: u64,
    /// The last dropped pipe's connect, if it may still be stuck.
    stuck_connect: Option<Arc<std::sync::atomic::AtomicBool>>,
    polling: bool,
    /// tabs.json as last read.
    last: Option<Arc<Vec<u8>>>,
    pub(crate) stills: HashMap<String, Still>,
    /// Goes up when the pages or whether BrowserBear is here change: what the
    /// window's rail draws, so a new still doesn't redraw the whole window.
    pub(crate) generation: u64,
    stills_asked: HashMap<String, Instant>,
    /// The thread whose Browser pane is on show, if one is: its rows' stills
    /// are asked for as they come due.
    showing: Option<Box<dyn Fn(&App) -> Option<String>>>,
    _poll: Task<()>,
}

/// The app's one AgentBrowser.
pub(crate) struct Browsers(pub(crate) Entity<AgentBrowser>);
impl Global for Browsers {}

pub(crate) fn install(cx: &mut App) -> Entity<AgentBrowser> {
    if let Some(b) = cx.try_global::<Browsers>() {
        return b.0.clone();
    }
    let entity = cx.new(AgentBrowser::new);
    cx.set_global(Browsers(entity.clone()));
    entity
}

pub(crate) fn model(cx: &App) -> Option<Entity<AgentBrowser>> {
    cx.try_global::<Browsers>().map(|b| b.0.clone())
}

pub(crate) const OPENING_KEY: &str = "open";

pub(crate) fn pending_key(cmd: &str, tab: &AgentTab) -> String {
    format!("{cmd}/{}", tab.id())
}

impl AgentBrowser {
    fn new(cx: &mut Context<Self>) -> Self {
        let poll = cx.spawn(async move |this, cx| loop {
            let Ok(last) = this.update(cx, |b, cx| {
                b.read(cx);
                b.last.clone()
            }) else {
                break;
            };
            // tabs.json is read and parsed off the main thread, only when
            // its bytes changed.
            if let Some(home) = HOME.clone() {
                let read = cx
                    .background_executor()
                    .spawn(async move { read_tabs(&bear::tabs_file(&home), last) })
                    .await;
                if let Some((bytes, state)) = read {
                    if this
                        .update(cx, |b, cx| b.took_tabs(bytes, state, cx))
                        .is_err()
                    {
                        break;
                    }
                }
            }
            cx.background_executor().timer(POLL).await;
        });
        AgentBrowser {
            tabs: vec![],
            agent_tabs: vec![],
            profile_tabs: vec![],
            port: 0,
            socket_there: false,
            browser_name: "Helium".into(),
            error: None,
            request_error: None,
            pending: HashSet::new(),
            pending_requests: HashMap::new(),
            next_request: 0,
            pipe: None,
            pipe_serial: 0,
            stuck_connect: None,
            polling: false,
            last: None,
            stills: HashMap::new(),
            generation: 0,
            stills_asked: HashMap::new(),
            showing: None,
            _poll: poll,
        }
    }

    /// BrowserBear is on this Mac: the rail's Browser button shows.
    pub(crate) fn available(&self) -> bool {
        self.port != 0 || self.socket_there
    }

    pub(crate) fn tabs_for(&self, thread: &str) -> Vec<AgentTab> {
        bear::for_thread(&self.tabs, thread)
    }

    /// How to tell which thread's pane is on show (the window's dock).
    pub(crate) fn watch_pane(&mut self, showing: impl Fn(&App) -> Option<String> + 'static) {
        self.showing = Some(Box::new(showing));
    }

    fn read(&mut self, cx: &mut Context<Self>) {
        let Some(home) = HOME.clone() else { return };
        if let Some(thread) = self.showing.as_ref().and_then(|f| f(cx)) {
            self.want_stills(&thread, cx);
        }
        let there = bear::socket(&home).exists();
        if there != self.socket_there {
            self.socket_there = there;
            self.generation += 1;
            cx.notify();
        }
        self.notice_closed(cx);
        self.poll_profiles(cx);
    }

    /// What `read_tabs` found new in tabs.json.
    fn took_tabs(
        &mut self,
        bytes: Arc<Vec<u8>>,
        state: Option<bear::AgentState>,
        cx: &mut Context<Self>,
    ) {
        self.last = Some(bytes);
        let Some(state) = state else { return };
        self.agent_tabs = state.tabs;
        if let Some(browser) = state.browser.filter(|b| !b.is_empty()) {
            self.browser_name = browser;
        }
        if state.port != self.port {
            self.port = state.port;
            self.generation += 1;
            cx.notify();
        }
        self.merge(cx);
    }

    fn merge(&mut self, cx: &mut Context<Self>) {
        let tabs = bear::merge(&self.agent_tabs, &self.profile_tabs);
        // Only a change is told: the window redraws for each.
        if tabs != self.tabs {
            self.tabs = tabs;
            let live: HashSet<String> = self.tabs.iter().map(AgentTab::id).collect();
            self.stills.retain(|id, _| live.contains(id));
            self.stills_asked.retain(|id, _| live.contains(id));
            self.generation += 1;
            cx.notify();
        }
    }

    fn set_error(&mut self, error: Option<String>, cx: &mut Context<Self>) {
        if error != self.error {
            self.error = error;
            cx.notify();
        }
    }

    /// A connection that closed is said, and the next request opens another.
    fn notice_closed(&mut self, cx: &mut Context<Self>) {
        let Some(why) = self.pipe.as_ref().and_then(Pipe::dead) else {
            return;
        };
        self.pipe = None;
        self.set_error(Some(why), cx);
        self.polling = false;
        self.profile_tabs.clear();
        self.merge(cx);
    }

    fn connection(&mut self) -> Option<&mut Pipe> {
        if self.pipe.is_none() {
            // One dropped while its connect was stuck: wait for that to return.
            if self
                .stuck_connect
                .as_ref()
                .is_some_and(|c| c.load(std::sync::atomic::Ordering::SeqCst))
            {
                return None;
            }
            let path = socket()?;
            self.pipe = Pipe::connect(path);
            self.pipe_serial += 1;
        }
        self.pipe.as_mut()
    }

    /// Sends a request and hands its answer to `done` on the main thread.
    fn send(
        &mut self,
        cmd: &str,
        args: Value,
        thread: Option<&str>,
        cx: &mut Context<Self>,
        done: impl FnOnce(&mut Self, Answer, &mut Context<Self>) + 'static,
    ) -> bool {
        let Some(pipe) = self.connection() else {
            return false;
        };
        let (_, rx) = pipe.request(cmd, args, thread);
        let serial = self.pipe_serial;
        cx.spawn(async move |this, cx| {
            let (got, timed_out) = answer(rx, cx).await;
            this.update(cx, |b, cx| {
                // BrowserBear stopped answering on this connection: drop it,
                // with whatever is still queued on it, so the next request
                // starts afresh rather than behind a stalled one.
                if timed_out && b.pipe_serial == serial {
                    if let Some(pipe) = b.pipe.take() {
                        b.stuck_connect = Some(pipe.connecting.clone());
                    }
                    b.polling = false;
                }
                done(b, got, cx);
            })
            .ok();
        })
        .detach();
        true
    }

    fn poll_profiles(&mut self, cx: &mut Context<Self>) {
        if self.polling {
            return;
        }
        self.polling = self.send("panelState", json!({}), None, cx, |b, got, cx| {
            b.polling = false;
            match got {
                Ok(result) => match serde_json::from_value::<bear::PanelState>(result) {
                    Ok(state) => {
                        b.set_error(b.request_error.clone(), cx);
                        b.profile_tabs = state
                            .tabs
                            .into_iter()
                            .filter(|t| t.bridge == Some(true))
                            .collect();
                        b.merge(cx);
                    }
                    Err(_) => b.set_error(
                        Some("BrowserBear sent an unreadable list of pages.".into()),
                        cx,
                    ),
                },
                Err(why) => b.set_error(Some(why), cx),
            }
        });
    }

    /// A button's request: `key` is what its spinner watches, in `pending`,
    /// until the answer comes.
    fn action(
        &mut self,
        cmd: &str,
        args: Value,
        thread: Option<&str>,
        key: String,
        cx: &mut Context<Self>,
    ) {
        self.request_error = None;
        self.error = None;
        self.next_request += 1;
        let request = self.next_request;
        self.pending.insert(key.clone());
        self.pending_requests.insert(key.clone(), request);
        cx.notify();
        let sent = self.send(cmd, args, thread, cx, move |b, got, cx| {
            if let Err(why) = got {
                b.request_error = Some(why.clone());
                b.error = Some(why);
            }
            b.answered(&key, request);
            cx.notify();
        });
        if !sent {
            self.error = Some("BrowserBear isn't running.".into());
            let key = self
                .pending_requests
                .iter()
                .find(|(_, r)| **r == request)
                .map(|(k, _)| k.clone());
            if let Some(key) = key {
                self.answered(&key, request);
            }
        }
    }

    fn answered(&mut self, key: &str, request: u64) {
        if self.pending_requests.get(key) != Some(&request) {
            return;
        }
        self.pending_requests.remove(key);
        self.pending.remove(key);
    }

    /// Done: tells the agent waiting on `handoff --wait` that Mike's finished.
    pub(crate) fn done(&mut self, tab: &AgentTab, cx: &mut Context<Self>) {
        self.action(
            "markDone",
            json!({ "tab": tab.tab_id }),
            None,
            pending_key("markDone", tab),
            cx,
        );
    }

    /// Show window: brings the page's real window to the front.
    pub(crate) fn show(&mut self, tab: &AgentTab, thread: &str, cx: &mut Context<Self>) {
        self.action(
            "panelShow",
            json!({ "tab": tab.tab_id, "profile": tab.profile_id() }),
            Some(thread),
            pending_key("panelShow", tab),
            cx,
        );
    }

    /// A new page in the agents' browser, behind Mike's windows.
    pub(crate) fn open(&mut self, url: &str, thread: &str, cx: &mut Context<Self>) {
        self.action(
            "open",
            json!({ "profile": "agent", "url": url }),
            Some(thread),
            OPENING_KEY.to_owned(),
            cx,
        );
    }

    /// Asks for the stills of a thread's pages that are due, while its pane
    /// is on show. None for a background tab Chrome isn't drawing, or one
    /// handed to Mike in his own Chrome, which BrowserBear leaves alone.
    fn want_stills(&mut self, thread: &str, cx: &mut Context<Self>) {
        let now = Instant::now();
        let due: Vec<AgentTab> = self
            .tabs_for(thread)
            .into_iter()
            .filter(|t| {
                self.stills_asked
                    .get(&t.id())
                    .is_none_or(|at| now.duration_since(*at) >= STILL_EVERY)
            })
            .collect();
        for tab in due {
            let id = tab.id();
            self.stills_asked.insert(id.clone(), now);
            let args = json!({ "tab": tab.tab_id, "profile": tab.profile_id(), "width": (STILL_WIDTH * 2.) as i64 });
            self.send("panelStill", args, Some(thread), cx, move |b, got, cx| {
                if let Some((bytes, at)) = got.ok().as_ref().and_then(bear::still) {
                    b.stills.insert(
                        id,
                        Still {
                            image: Arc::new(Image::from_bytes(ImageFormat::Jpeg, bytes)),
                            at,
                        },
                    );
                    cx.notify();
                }
            });
        }
    }
}

// ---------------------------------------------------------------- the pane

/// A tab that was closed, so it can be opened again by address.
#[derive(Clone, Default)]
struct ClosedTab {
    url: String,
    title: String,
    #[cfg(target_os = "macos")]
    binding: Option<crate::web_panels::named_profiles::NamedBinding>,
}

/// A page this thread's Browser has been to, for the History view.
#[derive(Clone, Default)]
struct Visited {
    url: String,
    title: String,
}

/// Find in the page through CEF's own find (`cef_browser_host_t::find`):
/// the page keeps the matches and the picked one; this is what the bar shows.
struct BrowserFind {
    input: Entity<InputState>,
    query: String,
    /// The match picked, from 0.
    active: Option<usize>,
    total: usize,
    /// A search is on its way: the count is left blank rather than saying
    /// "Not found" before the page has answered.
    pending: bool,
    /// Select the first match once when CEF initially only counted matches.
    activate_first: bool,
    /// Goes up with every search, so a slow answer for an old query can't
    /// overwrite a newer one.
    session: u64,
    thread: String,
    tab: String,
    /// Whether the page had the keyboard when Find opened: closing gives it
    /// back only then, so Find never takes focus it wasn't lent.
    page_had_keys: bool,
    /// The document this search belongs to. A new load or address means the
    /// old results are no longer this page's and the bar closes.
    loads: u32,
    address: String,
    /// CEF's identifier for this search, and the last one before it, so a
    /// report that arrives after a newer search is ignored.
    identifier: Option<i32>,
    previous_identifier: Option<i32>,
    /// The task reading CEF's results; replacing it cancels the old search.
    _results: Option<Task<()>>,
    _sub: Subscription,
}

/// What a thread's durable Browser record last contained, for the redraw
/// check: its tabs and selected index, without the timestamp.
type SavedShape = Option<(Vec<SavedTab>, usize)>;

type ProfileMenuChoices = Rc<RefCell<Option<Result<crate::web_panels::NamedProfileMenu, ()>>>>;

/// The address bar and the Browser's own views, made the first time the pane
/// draws.
#[derive(Default)]
pub(crate) struct BrowserPaneState {
    address: Option<Entity<InputState>>,
    profile_name: Option<Entity<InputState>>,
    /// The last profile list loaded for each conversation's new-tab menu.
    profile_menu_choices: HashMap<String, ProfileMenuChoices>,
    urls: HashMap<String, String>,
    agent_tabs: HashSet<String>,
    /// The list of pages' scroll, for its scroll bar.
    scroll: ScrollHandle,
    /// Where each thread's tabs are shown. The registry in web_panels.rs owns
    /// the tabs and their IDs; this only says the order the strip draws them
    /// in, so moving one never reopens a page.
    order: HashMap<String, Vec<String>>,
    /// Tabs kept at the front that × and Close others leave alone, as a
    /// pinned browser tab is. Their IDs are the registry's.
    pinned: HashSet<String>,
    /// Threads whose saved Browser tabs have had their one chance to come
    /// back after a normal restart. The registry keeps the tabs themselves.
    lifetime_restored: HashSet<String>,
    /// What the durable file last got for a thread, so a redraw of unchanged
    /// tabs doesn't rewrite it.
    lifetime_saved: HashMap<String, SavedShape>,
    /// Threads whose saved record this build can't open (a named profile is
    /// W07's), left on disk untouched until a live tab replaces it.
    lifetime_held: HashSet<String>,
    /// Writes the durable records once on the way out.
    quit: Option<Subscription>,
    /// Tabs closed this run, newest last, for Reopen.
    closed: HashMap<String, Vec<ClosedTab>>,
    /// Pages visited in this thread's Browser, newest last, for History.
    history: HashMap<String, Vec<Visited>>,
    history_open: bool,
    history_scroll: ScrollHandle,
    /// The page's editing commands (Cut, Copy, Paste and the rest) while
    /// they're on show.
    edit_open: bool,
    find: Option<BrowserFind>,
    find_last_query: String,
    /// The focus the strip and toolbar take when clicked, so their keys
    /// (Ctrl-Tab, ⌘F, and so on) work without stealing the page's.
    focus: Option<FocusHandle>,
    /// Why the last tab action couldn't happen, beside the strip.
    notice: Option<String>,
    _subs: Vec<Subscription>,
}

impl BrowserPaneState {
    fn browser_is_agents(&self, thread: &str, cx: &App) -> bool {
        model(cx).is_some_and(|model| {
            let bear = model.read(cx);
            bear.available()
                && (self.agent_tabs.contains(thread)
                    || (!self.urls.contains_key(thread)
                        && crate::web_panels::browser_tabs(thread, cx).is_empty()
                        && !bear.tabs_for(thread).is_empty()))
        })
    }

    /// The focus the strip and toolbar take when clicked, made once.
    fn focus(&mut self, cx: &mut Context<SidePane>) -> FocusHandle {
        self.focus.get_or_insert_with(|| cx.focus_handle()).clone()
    }

    /// This thread's tabs in the order the strip shows them, read only (the
    /// dump asks this too).
    fn shown_tabs(&self, thread: &str, cx: &App) -> Vec<crate::web_panels::BrowserTab> {
        let registry = crate::web_panels::browser_tabs(thread, cx);
        let mut by_id: HashMap<String, crate::web_panels::BrowserTab> = registry
            .iter()
            .cloned()
            .map(|tab| (tab.id.clone(), tab))
            .collect();
        let mut out = Vec::with_capacity(registry.len());
        if let Some(order) = self.order.get(thread) {
            for id in order {
                if let Some(tab) = by_id.remove(id) {
                    out.push(tab);
                }
            }
        }
        for tab in registry {
            if by_id.remove(&tab.id).is_some() {
                out.push(tab);
            }
        }
        // Pinned tabs sit first, as Chrome's do, in the order they were in.
        out.sort_by_key(|tab| !self.pinned.contains(&tab.id));
        out
    }

    /// This thread's tabs in the order the strip shows them. The registry
    /// keeps the tabs and their IDs; this only orders those IDs, appending
    /// any the registry gained since and dropping any it lost.
    fn ordered_tabs(&mut self, thread: &str, cx: &App) -> Vec<crate::web_panels::BrowserTab> {
        let tabs = self.shown_tabs(thread, cx);
        self.set_order(thread, &tabs);
        tabs
    }

    fn set_order(&mut self, thread: &str, tabs: &[crate::web_panels::BrowserTab]) {
        self.set_order_ids(
            thread,
            &tabs.iter().map(|tab| tab.id.clone()).collect::<Vec<_>>(),
        );
    }

    fn set_order_ids(&mut self, thread: &str, ids: &[String]) {
        self.order.insert(thread.to_owned(), ids.to_vec());
    }

    fn remember_closed(
        &mut self,
        thread: &str,
        tab: &crate::web_panels::BrowserTab,
        page: Option<&Rc<threadbear_web::PanelPage>>,
    ) {
        if tab.isolated {
            return;
        }
        let title = page
            .map(|p| p.title())
            .filter(|title| !title.is_empty())
            .unwrap_or_else(|| tab.url.clone());
        let closed = self.closed.entry(thread.to_owned()).or_default();
        closed.push(ClosedTab {
            url: page
                .map(|p| p.address())
                .filter(|url| !url.is_empty())
                .unwrap_or_else(|| tab.url.clone()),
            title,
            #[cfg(target_os = "macos")]
            binding: tab.binding.clone(),
        });
        if closed.len() > CLOSED_LIMIT {
            let extra = closed.len() - CLOSED_LIMIT;
            closed.drain(..extra);
        }
    }

    fn last_closed(&self, thread: &str) -> Option<ClosedTab> {
        self.closed.get(thread)?.last().cloned()
    }

    fn toggle_pin(&mut self, thread: &str, id: &str, cx: &mut Context<SidePane>) {
        if !self.pinned.remove(id) {
            self.pinned.insert(id.to_owned());
        }
        let tabs = self.ordered_tabs(thread, cx);
        self.set_order(thread, &tabs);
        cx.notify();
    }

    /// A page shown in the pane, for History: not while it's loading or a
    /// page that isn't the web.
    fn note_visit(&mut self, thread: &str, url: &str, title: &str) {
        if threadbear_web::site(url).is_none() {
            return;
        }
        let title = if title.trim().is_empty() {
            browser_host(url)
        } else {
            title.trim().to_owned()
        };
        let history = self.history.entry(thread.to_owned()).or_default();
        if let Some(last) = history.last_mut() {
            if last.url == url {
                last.title = title;
                return;
            }
        }
        history.push(Visited {
            url: url.to_owned(),
            title,
        });
        if history.len() > HISTORY_LIMIT {
            let extra = history.len() - HISTORY_LIMIT;
            history.drain(..extra);
        }
    }
}

impl SidePane {
    /// This thread's tabs in strip order, with each live page's current
    /// address where it has one. A restored tab that hasn't been chosen yet
    /// has no page, so the address saved for it stays as it was.
    fn browser_tabs_for_lifetime(
        &self,
        thread: &str,
        cx: &App,
    ) -> Vec<crate::web_panels::BrowserTab> {
        let mut tabs = self.browser.shown_tabs(thread, cx);
        for tab in &mut tabs {
            if let Some(url) = crate::web_panels::browser_lifetime_url(thread, &tab.id, cx) {
                tab.url = url;
            }
        }
        tabs
    }

    /// Restore this thread's saved tabs the first time its Web tabs draw.
    /// Only a known local thread, and only while it has no live tab of its
    /// own, so another thread or a page opened since the restart never has
    /// its record pressed over it. Nothing here makes a page: the selected
    /// tab starts Chromium when the pane draws it, and the others wait.
    fn restore_browser_lifetime_once(&mut self, thread: &str, cx: &mut Context<Self>) {
        if self.browser.lifetime_restored.contains(thread) {
            return;
        }
        let Some(app) = self.app.upgrade() else {
            return;
        };
        if !app.read(cx).threads.contains_key(thread) {
            return;
        }
        self.browser.lifetime_restored.insert(thread.to_owned());
        if !crate::web_panels::browser_tabs(thread, cx).is_empty() {
            return;
        }
        let Some(record) = crate::web_panels::browser_lifetime_load()
            .into_iter()
            .find(|record| record.thread == thread)
        else {
            self.browser.lifetime_saved.insert(thread.to_owned(), None);
            return;
        };
        // Named profiles restore against the current controller. A saved tab
        // with a missing or foreign profile is skipped, never opened under the
        // default context.
        #[cfg(target_os = "macos")]
        let restored = crate::web_panels::restore_browser_lifetime_named(&record, cx);
        #[cfg(not(target_os = "macos"))]
        let restored = crate::web_panels::restore_browser_lifetime(&record, |_| false, cx);
        if restored.ids.is_empty() {
            // No saved tab could be opened; leave the record rather than
            // rewriting it as empty.
            self.browser.lifetime_held.insert(thread.to_owned());
            return;
        }
        self.browser.set_order_ids(thread, &restored.ids);
        self.browser.pinned.extend(restored.pinned);
        // What this draw would save, so it isn't written merely for having
        // restored. A later change still goes through.
        let tabs = self.browser_tabs_for_lifetime(thread, cx);
        let selected = crate::web_panels::browser_selected(thread, cx);
        let shape = tab_lifetime::record_tabs_with(
            thread,
            &tabs,
            selected.as_deref(),
            &self.browser.pinned,
            0,
            |tab| tab.profile_id().map(|profile| profile.as_str().to_owned()),
        )
        .map(|record| (record.tabs, record.selected));
        self.browser.lifetime_saved.insert(thread.to_owned(), shape);
    }

    /// Write this thread's tabs (order, selected index, pins and safe
    /// addresses) only when they changed. `save_thread` leaves the other
    /// threads' records alone.
    fn save_browser_lifetime(&mut self, thread: &str, cx: &mut Context<Self>) {
        let tabs = self.browser_tabs_for_lifetime(thread, cx);
        let has_durable_tab = tabs.iter().any(|tab| !tab.isolated);
        if !has_durable_tab
            && (self.browser.lifetime_held.contains(thread)
                || !self.browser.lifetime_saved.contains_key(thread))
        {
            return;
        }
        self.browser.lifetime_held.remove(thread);
        if !self
            .app
            .upgrade()
            .is_some_and(|app| app.read(cx).threads.contains_key(thread))
        {
            return;
        }
        let selected = crate::web_panels::browser_selected(thread, cx);
        let record = tab_lifetime::record_tabs_with(
            thread,
            &tabs,
            selected.as_deref(),
            &self.browser.pinned,
            crate::pane_store::now(),
            |tab| tab.profile_id().map(|profile| profile.as_str().to_owned()),
        );
        let shape = record
            .as_ref()
            .map(|record| (record.tabs.clone(), record.selected));
        if self.browser.lifetime_saved.get(thread) == Some(&shape) {
            return;
        }
        tab_lifetime::save_thread(thread, record, |_| true);
        self.browser.lifetime_saved.insert(thread.to_owned(), shape);
    }

    /// A normal quit writes every thread whose Browser this run touched or
    /// restored, so a page that finished loading after the last draw is in
    /// the next launch's record. Threads never drawn are left on disk.
    fn save_all_browser_lifetimes(&mut self, cx: &mut Context<Self>) {
        let threads: Vec<String> = self
            .app
            .upgrade()
            .map(|app| app.read(cx).threads.keys().cloned().collect())
            .unwrap_or_default();
        for thread in threads {
            if self.browser.lifetime_restored.contains(&thread)
                || !crate::web_panels::browser_tabs(&thread, cx).is_empty()
            {
                self.save_browser_lifetime(&thread, cx);
            }
        }
    }

    fn browser_address(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Entity<InputState> {
        if let Some(input) = &self.browser.address {
            return input.clone();
        }
        let input = cx.new(|cx| InputState::new(window, cx));
        let sub = cx.subscribe_in(
            &input,
            window,
            |this, input, ev: &InputEvent, window, cx| {
                if let InputEvent::PressEnter { .. } = ev {
                    this.browser_go(input, window, cx);
                }
            },
        );
        self.browser.address = Some(input.clone());
        self.browser._subs.push(sub);
        input
    }

    /// Escape in the address bar: the draft goes, the keys go back to the
    /// page, and the address stays where it was, as a browser's does.
    fn browser_address_escape(
        &mut self,
        input: &Entity<InputState>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        input.update(cx, |s, cx| s.set_value("", window, cx));
        window.blur(cx);
        if let Some(thread) = self.thread(cx) {
            if let Some(id) = crate::web_panels::browser_selected(&thread.id, cx) {
                if let Some(page) = crate::web_panels::browser_tab_page(&thread.id, &id, cx) {
                    page.try_native_focus();
                }
            }
        }
        cx.notify();
    }

    /// The named profiles this conversation may open, or an inline error if
    /// the named catalog is refused or corrupt. Normal and temporary opens do
    /// not depend on this result.
    fn browser_profile_choices(
        &mut self,
        thread: &str,
        cx: &mut Context<Self>,
    ) -> Result<crate::web_panels::NamedProfileMenu, ()> {
        match crate::web_panels::named_profile_menu(thread, cx) {
            Ok(menu) => {
                cx.notify();
                Ok(menu)
            }
            Err(_) => {
                self.browser.notice = Some(tr!("Named Browser profiles are unavailable").into());
                cx.notify();
                Err(())
            }
        }
    }

    fn browser_profile_name(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Entity<InputState> {
        if let Some(input) = &self.browser.profile_name {
            return input.clone();
        }
        let input = cx.new(|cx| InputState::new(window, cx));
        input.update(cx, |state, cx| {
            state.set_placeholder(tr!("Profile name").to_owned(), window, cx);
        });
        self.browser.profile_name = Some(input.clone());
        input
    }

    /// The small menu opening a tab in the default, the temporary context, or
    /// one of this conversation's named profiles. The + button beside it keeps
    /// opening a normal tab directly, as before. It follows T3's
    /// `ServerBrowserContexts.contextFor(profileId, isolationKey)` split and
    /// Orca's owner-scoped profile list; no source is copied.
    fn browser_new_tab_menu(
        &mut self,
        thread: &ThreadSummary,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let side = cx.entity().downgrade();
        let thread_id = thread.id.clone();
        let owner_handle = window.window_handle();
        let tip = tr!("New tab in a profile");
        let full = crate::web_panels::browser_at_capacity(cx);
        let menu_choices = self
            .browser
            .profile_menu_choices
            .entry(thread.id.clone())
            .or_default()
            .clone();
        let menu_build_choices = menu_choices.clone();
        let menu_side = side.clone();
        let menu_thread = thread_id.clone();
        let menu_id = SharedString::from(format!("browser-new-tab-profile-{}", thread.id));
        Button::new(menu_id)
            .label(tr!("Profiles"))
            .small()
            .outline()
            .dropdown_caret(true)
            .tooltip(tip)
            .disabled(full)
            .dropdown_menu(move |menu: PopupMenu, window, cx| {
                let data: Result<crate::web_panels::NamedProfileMenu, ()> = (*menu_build_choices
                    .borrow())
                .clone()
                .unwrap_or(Ok(crate::web_panels::NamedProfileMenu::default()));
                let normal = menu_side.clone();
                let mut menu = menu.item(
                    PopupMenuItem::new(tr!("Normal tab"))
                        .icon(crate::icons::symbol("plus"))
                        .on_click(move |_, _, cx| {
                            let normal = normal.clone();
                            cx.defer(move |cx| {
                                let _ = owner_handle.update(cx, |_, window, cx| {
                                    normal
                                        .update(cx, |this, cx| {
                                            this.browser_new_normal_tab(window, cx)
                                        })
                                        .ok();
                                });
                            });
                        }),
                );
                #[cfg(target_os = "macos")]
                {
                    let temporary = menu_side.clone();
                    let temporary_thread = menu_thread.clone();
                    let owner = owner_handle;
                    menu = menu.item(
                        PopupMenuItem::new(tr!("Temporary tab"))
                            .icon(crate::icons::symbol("rectangle.dashed"))
                            .on_click(move |_, _, cx| {
                                let temporary = temporary.clone();
                                let temporary_thread = temporary_thread.clone();
                                cx.defer(move |cx| {
                                    let _ = owner.update(cx, |_, window, cx| {
                                        let _ = temporary.update(cx, |this, cx| {
                                            this.browser_new_temporary_tab(
                                                &temporary_thread,
                                                window,
                                                cx,
                                            )
                                        });
                                    });
                                });
                            }),
                    );
                }
                match data {
                    Ok(data) if data.profiles.is_empty() => {
                        menu = menu
                            .item(PopupMenuItem::new(tr!("No named profiles yet")).disabled(true));
                        if data.has_default {
                            let side = menu_side.clone();
                            let thread = menu_thread.clone();
                            let owner = owner_handle;
                            menu = menu.separator().item(
                                PopupMenuItem::new(tr!("Stop using a default for new tabs"))
                                    .on_click(move |_, _, cx| {
                                        let side = side.clone();
                                        let thread = thread.clone();
                                        cx.defer(move |cx| {
                                            let _ = owner.update(cx, |_, _, cx| {
                                                let _ = side.update(cx, |this, cx| {
                                                    this.browser_clear_default_named_profile(
                                                        &thread, cx,
                                                    )
                                                });
                                            });
                                        });
                                    }),
                            );
                        }
                    }
                    Ok(data) => {
                        let stale_default =
                            data.has_default && !data.profiles.iter().any(|entry| entry.is_default);
                        for choice in data.profiles.clone() {
                            let profile = choice.id.clone();
                            let label = choice.label.clone();
                            let title = if choice.is_default {
                                threadbear_core::trf!("★ {label}", label = label.clone())
                            } else {
                                label.clone()
                            };
                            let side = menu_side.clone();
                            let thread = menu_thread.clone();
                            let owner = owner_handle;
                            menu = menu.item(
                                PopupMenuItem::new(title)
                                    .icon(crate::icons::symbol("person.crop.circle"))
                                    .on_click(move |_, _, cx| {
                                        let side = side.clone();
                                        let thread = thread.clone();
                                        let profile = profile.clone();
                                        cx.defer(move |cx| {
                                            let _ = owner.update(cx, |_, window, cx| {
                                                let _ = side.update(cx, |this, cx| {
                                                    this.browser_new_named_tab(
                                                        &thread, &profile, window, cx,
                                                    )
                                                });
                                            });
                                        });
                                    }),
                            );
                        }
                        #[cfg(target_os = "macos")]
                        if let Some(source) =
                            crate::web_panels::browser_clone_witness(&menu_thread, cx)
                        {
                            menu = Self::browser_clone_submenu(
                                menu,
                                menu_side.clone(),
                                Rc::new(source),
                                &data.profiles,
                                window,
                                cx,
                            );
                        }
                        let entries = data.profiles;
                        let manage_side = menu_side.clone();
                        let manage_thread = menu_thread.clone();
                        menu = menu.submenu_with_icon(
                            Some(crate::icons::symbol("gearshape")),
                            tr!("Manage named profiles"),
                            window,
                            cx,
                            move |mut sub, _window, _cx| {
                                for choice in entries.clone() {
                                    let rename_side = manage_side.clone();
                                    let rename_thread = manage_thread.clone();
                                    let rename_id = choice.id.clone();
                                    let rename_label = choice.label.clone();
                                    let owner = owner_handle;
                                    sub = sub.item(
                                        PopupMenuItem::new(threadbear_core::trf!(
                                            "Rename \"{label}\"…",
                                            label = choice.label.clone()
                                        ))
                                        .on_click(move |_, _, cx| {
                                            let side = rename_side.clone();
                                            let thread = rename_thread.clone();
                                            let id = rename_id.clone();
                                            let label = rename_label.clone();
                                            cx.defer(move |cx| {
                                                let _ = owner.update(cx, |_, window, cx| {
                                                    let _ = side.update(cx, |this, cx| {
                                                        this.browser_rename_profile_dialog(
                                                            &thread, &id, &label, window, cx,
                                                        )
                                                    });
                                                });
                                            });
                                        }),
                                    );

                                    let default_side = manage_side.clone();
                                    let default_thread = manage_thread.clone();
                                    let default_id = choice.id.clone();
                                    let default_label = choice.label.clone();
                                    let default_title = if choice.is_default {
                                        threadbear_core::trf!(
                                            "Stop using \"{label}\" for new tabs",
                                            label = choice.label.clone()
                                        )
                                    } else {
                                        threadbear_core::trf!(
                                            "Use \"{label}\" for new tabs",
                                            label = choice.label.clone()
                                        )
                                    };
                                    let was_default = choice.is_default;
                                    let owner = owner_handle;
                                    sub = sub.item(
                                        PopupMenuItem::new(default_title)
                                            .checked(was_default)
                                            .on_click(move |_, _, cx| {
                                                let side = default_side.clone();
                                                let thread = default_thread.clone();
                                                let id = default_id.clone();
                                                let label = default_label.clone();
                                                cx.defer(move |cx| {
                                                    let _ = owner.update(cx, |_, _, cx| {
                                                        let _ = side.update(cx, |this, cx| {
                                                            if was_default {
                                                                this.browser_clear_default_named_profile(
                                                                    &thread, cx,
                                                                )
                                                            } else {
                                                                this.browser_set_default_named_profile(
                                                                    &thread, &id, &label, cx,
                                                                )
                                                            }
                                                        });
                                                    });
                                                });
                                            }),
                                    );

                                    let remove_side = manage_side.clone();
                                    let remove_thread = manage_thread.clone();
                                    let remove_id = choice.id.clone();
                                    let remove_label = choice.label.clone();
                                    let can_remove = choice.can_remove;
                                    let owner = owner_handle;
                                    sub = sub.item(
                                        PopupMenuItem::new(threadbear_core::trf!(
                                            "Remove \"{label}\"…",
                                            label = choice.label.clone()
                                        ))
                                        .disabled(!can_remove)
                                        .on_click(move |_, _, cx| {
                                            let side = remove_side.clone();
                                            let thread = remove_thread.clone();
                                            let id = remove_id.clone();
                                            let label = remove_label.clone();
                                            cx.defer(move |cx| {
                                                let _ = owner.update(cx, |_, window, cx| {
                                                    let _ = side.update(cx, |this, cx| {
                                                        this.browser_remove_profile_dialog(
                                                            &thread, &id, &label, window, cx,
                                                        )
                                                    });
                                                });
                                            });
                                        }),
                                    );
                                }
                                if stale_default {
                                    let side = manage_side.clone();
                                    let thread = manage_thread.clone();
                                    let owner = owner_handle;
                                    sub = sub.separator().item(
                                        PopupMenuItem::new(tr!(
                                            "Stop using a default for new tabs"
                                        ))
                                        .on_click(move |_, _, cx| {
                                            let side = side.clone();
                                            let thread = thread.clone();
                                            cx.defer(move |cx| {
                                                let _ = owner.update(cx, |_, _, cx| {
                                                    let _ = side.update(cx, |this, cx| {
                                                        this.browser_clear_default_named_profile(
                                                            &thread, cx,
                                                        )
                                                    });
                                                });
                                            });
                                        }),
                                    );
                                }
                                sub
                            },
                        );
                    }
                    Err(()) => {
                        menu = menu.item(
                            PopupMenuItem::new(tr!("Named profiles are unavailable"))
                                .disabled(true),
                        );
                    }
                }
                let create = menu_side.clone();
                let create_thread = menu_thread.clone();
                let owner = owner_handle;
                menu.separator().item(
                    PopupMenuItem::new(tr!("New named profile…"))
                        .icon(crate::icons::symbol("plus.circle"))
                        .on_click(move |_, _, cx| {
                            let create = create.clone();
                            let create_thread = create_thread.clone();
                            cx.defer(move |cx| {
                                let _ = owner.update(cx, |_, window, cx| {
                                    let _ = create.update(cx, |this, cx| {
                                        this.browser_new_profile_dialog(&create_thread, window, cx)
                                    });
                                });
                            });
                        }),
                )
            })
            .on_open_change(move |open, _window, cx| {
                if !*open {
                    return;
                }
                let loaded = side
                    .update(cx, |this, cx| this.browser_profile_choices(&thread_id, cx))
                    .ok()
                    .unwrap_or(Err(()));
                *menu_choices.borrow_mut() = Some(loaded);
                let _ = side.update(cx, |_, cx| cx.notify());
            })
            .into_any_element()
    }

    /// The one Profiles-menu submenu that clones the selected tab into another
    /// named profile. Kept out of the long menu renderer; the source witness
    /// was captured when the menu opened and is rechecked in the click.
    #[cfg(target_os = "macos")]
    fn browser_clone_submenu(
        menu: PopupMenu,
        side: WeakEntity<Self>,
        source: Rc<crate::web_panels::BrowserCloneWitness>,
        profiles: &[crate::web_panels::NamedProfileChoice],
        window: &mut Window,
        cx: &mut Context<PopupMenu>,
    ) -> PopupMenu {
        let source_profile = source.profile.as_deref();
        let targets: Vec<_> = profiles
            .iter()
            .filter(|choice| source_profile != Some(choice.id.as_str()))
            .cloned()
            .collect();
        if targets.is_empty() {
            return menu;
        }
        let thread = source.thread.clone();
        let owner = window.window_handle();
        menu.submenu_with_icon(
            Some(crate::icons::symbol("doc.on.doc")),
            tr!("Clone this tab to…"),
            window,
            cx,
            move |mut sub, _window, _cx| {
                for choice in &targets {
                    let side = side.clone();
                    let thread = thread.clone();
                    let source = Rc::clone(&source);
                    let profile = choice.id.clone();
                    sub = sub.item(
                        PopupMenuItem::new(threadbear_core::trf!(
                            "Clone to \"{label}\"",
                            label = choice.label.clone()
                        ))
                        .on_click(move |_, _, cx| {
                            let side = side.clone();
                            let thread = thread.clone();
                            let source = Rc::clone(&source);
                            let profile = profile.clone();
                            cx.defer(move |cx| {
                                let _ = owner.update(cx, |_, window, cx| {
                                    let _ = side.update(cx, |this, cx| {
                                        this.browser_clone_tab_to_profile(
                                            &thread,
                                            source.as_ref(),
                                            &profile,
                                            window,
                                            cx,
                                        )
                                    });
                                });
                            });
                        }),
                    );
                }
                sub
            },
        )
    }

    fn browser_new_profile_dialog(
        &mut self,
        thread: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        use gpui_kit::component::dialog::DialogButtonProps;
        use gpui_kit::component::WindowExt as _;
        let field = self.browser_profile_name(window, cx);
        field.update(cx, |state, cx| state.set_value("", window, cx));
        let side = cx.entity().downgrade();
        let thread = thread.to_owned();
        let dialog_field = field.clone();
        window.open_alert_dialog(cx, move |dialog, _, _| {
            let field = dialog_field.clone();
            let side = side.clone();
            let thread = thread.clone();
            dialog
                .title(tr!("New named Browser profile"))
                .description(tr!("A short name. It belongs to this conversation."))
                .width(px(360.))
                .child(Input::new(&field))
                .button_props(
                    DialogButtonProps::default()
                        .ok_text(tr!("Create"))
                        .show_cancel(true),
                )
                .on_ok(move |_, window, cx| {
                    let name = field.read(cx).value();
                    side.update(cx, |this, cx| {
                        this.browser_create_named_profile(&thread, &name, window, cx)
                    })
                    .unwrap_or(false)
                })
        });
        let handle = field.read(cx).focus_handle(cx);
        window.focus(&handle, cx);
        crate::web_panels::keyboard_to_app(window);
    }

    fn browser_rename_profile_dialog(
        &mut self,
        thread: &str,
        profile: &str,
        label: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        use gpui_kit::component::dialog::DialogButtonProps;
        use gpui_kit::component::WindowExt as _;
        let field = self.browser_profile_name(window, cx);
        field.update(cx, |state, cx| {
            state.set_value(label, window, cx);
            state.select_all(window, cx);
        });
        let side = cx.entity().downgrade();
        let thread = thread.to_owned();
        let profile = profile.to_owned();
        let dialog_field = field.clone();
        window.open_alert_dialog(cx, move |dialog, _, _| {
            let field = dialog_field.clone();
            let side = side.clone();
            let thread = thread.clone();
            let profile = profile.clone();
            dialog
                .title(tr!("Rename named Browser profile"))
                .description(tr!(
                    "A short name. The profile and its site data stay the same."
                ))
                .width(px(360.))
                .child(Input::new(&field))
                .button_props(
                    DialogButtonProps::default()
                        .ok_text(tr!("Rename"))
                        .show_cancel(true),
                )
                .on_ok(move |_, window, cx| {
                    let name = field.read(cx).value();
                    side.update(cx, |this, cx| {
                        this.browser_rename_named_profile(&thread, &profile, &name, window, cx)
                    })
                    .unwrap_or(false)
                })
        });
        let handle = field.read(cx).focus_handle(cx);
        window.focus(&handle, cx);
        crate::web_panels::keyboard_to_app(window);
    }

    fn browser_remove_profile_dialog(
        &mut self,
        thread: &str,
        profile: &str,
        label: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        use gpui_kit::component::dialog::DialogButtonProps;
        use gpui_kit::component::WindowExt as _;
        let side = cx.entity().downgrade();
        let thread = thread.to_owned();
        let profile = profile.to_owned();
        let label = label.to_owned();
        window.open_alert_dialog(cx, move |dialog, _, _| {
            let side = side.clone();
            let thread = thread.clone();
            let profile = profile.clone();
            let label = label.clone();
            dialog
                .title(tr!("Remove named Browser profile"))
                .description(threadbear_core::trf!(
                    "This removes {label} from your profiles and keeps its site data on disk. Close its tabs first.",
                    label = label
                ))
                .width(px(420.))
                .button_props(
                    DialogButtonProps::default()
                        .ok_text(tr!("Remove"))
                        .show_cancel(true),
                )
                .on_ok(move |_, window, cx| {
                    side.update(cx, |this, cx| {
                        this.browser_remove_named_profile(&thread, &profile, window, cx)
                    })
                    .unwrap_or(false)
                })
        });
        crate::web_panels::keyboard_to_app(window);
    }

    /// A separate confirmation for one exact origin/profile site-data reset.
    /// The plan captured here is rechecked again inside the command; the
    /// dialog never sends anything if the click or the page changes.
    #[cfg(target_os = "macos")]
    fn browser_site_data_dialog(
        &mut self,
        thread: &str,
        tab: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        use gpui_kit::component::dialog::DialogButtonProps;
        use gpui_kit::component::WindowExt as _;
        let plan = match crate::web_panels::site_data_plan_for(thread, tab, cx) {
            Ok(plan) => plan,
            Err(refusal) => {
                self.browser.notice = Some(site_data_refusal(refusal));
                cx.notify();
                return;
            }
        };
        let thread = plan.thread.clone();
        let tab = plan.tab.clone();
        let Some(token) = crate::web_panels::begin_site_data(&thread, &tab, cx) else {
            self.browser.notice = Some(site_data_refusal(
                crate::web_panels::site_data::Refusal::Busy,
            ));
            cx.notify();
            return;
        };
        let origin = plan.origin().as_str();
        let profile = plan.profile_label().to_owned();
        let side = cx.entity().downgrade();
        let cancel_thread = thread.clone();
        let cancel_tab = tab.clone();
        window.open_alert_dialog(cx, move |dialog, _, _| {
            let plan = plan.clone();
            let ok_side = side.clone();
            let cancel_side = side.clone();
            let close_side = side.clone();
            let origin = origin.clone();
            let profile = profile.clone();
            let cancel_thread = cancel_thread.clone();
            let cancel_tab = cancel_tab.clone();
            let close_thread = cancel_thread.clone();
            let close_tab = cancel_tab.clone();
            dialog
                .title(tr!("Reset this page's site data?"))
                .description(threadbear_core::trf!(
                    "This clears local and session storage, IndexedDB, Cache Storage and service workers for {origin} in \"{profile}\". Cookies, passwords and the HTTP cache stay. Other profiles and sites are not changed.",
                    origin = origin,
                    profile = profile
                ))
                .width(px(440.))
                .button_props(
                    DialogButtonProps::default()
                        .ok_text(tr!("Reset site data"))
                        .show_cancel(true),
                )
                .on_cancel(move |_, _, cx| {
                    let _ = cancel_side.update(cx, |this, cx| {
                        this.browser_site_data_cancel(&cancel_thread, &cancel_tab, token, cx);
                    });
                    true
                })
                .on_close(move |_, _, cx| {
                    let _ = close_side.update(cx, |this, cx| {
                        this.browser_site_data_closed(&close_thread, &close_tab, token, cx);
                    });
                })
                .on_ok(move |_, _, cx| {
                    let plan = plan.clone();
                    ok_side
                        .update(cx, |this, cx| {
                            this.browser_site_data_reset(plan, token, cx);
                            true
                        })
                        .unwrap_or(false)
                })
        });
        crate::web_panels::keyboard_to_app(window);
    }

    #[cfg(target_os = "macos")]
    fn browser_site_data_cancel(
        &mut self,
        thread: &str,
        tab: &str,
        token: u64,
        cx: &mut Context<Self>,
    ) {
        crate::web_panels::end_site_data(thread, tab, token, cx);
        cx.notify();
    }

    #[cfg(target_os = "macos")]
    fn browser_site_data_closed(
        &mut self,
        thread: &str,
        tab: &str,
        token: u64,
        cx: &mut Context<Self>,
    ) {
        crate::web_panels::end_site_data_if_idle(thread, tab, token, cx);
        cx.notify();
    }

    /// Sends the fixed reset and reports only after its reply and a second
    /// exact witness check. The task is detached so the dialog closes at once.
    #[cfg(target_os = "macos")]
    fn browser_site_data_reset(
        &mut self,
        plan: crate::web_panels::site_data::Plan,
        token: u64,
        cx: &mut Context<Self>,
    ) {
        let thread = plan.thread.clone();
        let tab = plan.tab.clone();
        if !crate::web_panels::mark_site_data_sending(&thread, &tab, token, cx) {
            self.browser.notice = Some(site_data_refusal(
                crate::web_panels::site_data::Refusal::Busy,
            ));
            cx.notify();
            return;
        }
        let origin = plan.origin().as_str();
        let profile = plan.profile_label().to_owned();
        cx.spawn(async move |this, cx| {
            let outcome = crate::web_panels::site_data::reset(plan, cx).await;
            let _ = this.update(cx, |this, cx| {
                crate::web_panels::end_site_data(&thread, &tab, token, cx);
                this.browser.notice = Some(site_data_outcome(outcome, &origin, &profile));
                cx.notify();
            });
        })
        .detach();
    }

    fn browser_create_named_profile(
        &mut self,
        thread: &str,
        name: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        match crate::web_panels::create_named_profile(thread, name, cx) {
            Ok((profile, _)) => {
                self.browser.notice = None;
                self.browser.profile_menu_choices.remove(thread);
                self.browser_new_named_tab(thread, &profile, window, cx);
                true
            }
            Err(_) => {
                self.browser.notice = Some(tr!("The Browser profile couldn't be created.").into());
                cx.notify();
                false
            }
        }
    }

    fn browser_rename_named_profile(
        &mut self,
        thread: &str,
        profile: &str,
        name: &str,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        match crate::web_panels::rename_named_profile(thread, profile, name, cx) {
            Ok((_, label)) => {
                self.browser.notice = Some(
                    threadbear_core::trf!("Renamed the profile to {label}.", label = label).into(),
                );
                self.browser.profile_menu_choices.remove(thread);
                cx.notify();
                true
            }
            Err(reason) => {
                self.browser.notice = Some(reason.into());
                cx.notify();
                false
            }
        }
    }

    fn browser_remove_named_profile(
        &mut self,
        thread: &str,
        profile: &str,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        match crate::web_panels::remove_named_profile(thread, profile, cx) {
            Ok(()) => {
                self.browser.notice = Some(
                    tr!("Removed the profile from your profiles. Its site data is still on disk.")
                        .into(),
                );
                self.browser.profile_menu_choices.remove(thread);
                cx.notify();
                true
            }
            Err(reason) => {
                self.browser.notice = Some(reason.into());
                cx.notify();
                false
            }
        }
    }

    fn browser_set_default_named_profile(
        &mut self,
        thread: &str,
        profile: &str,
        label: &str,
        cx: &mut Context<Self>,
    ) {
        match crate::web_panels::set_default_named_profile(thread, profile, cx) {
            Ok(()) => {
                self.browser.notice =
                    Some(threadbear_core::trf!("New tabs now use {label}.", label = label).into());
                self.browser.profile_menu_choices.remove(thread);
                cx.notify();
            }
            Err(reason) => {
                self.browser.notice = Some(reason.into());
                cx.notify();
            }
        }
    }

    fn browser_clear_default_named_profile(&mut self, thread: &str, cx: &mut Context<Self>) {
        match crate::web_panels::clear_default_named_profile(thread, cx) {
            Ok(()) => {
                self.browser.notice = Some(tr!("New tabs use the normal Browser context.").into());
                self.browser.profile_menu_choices.remove(thread);
                cx.notify();
            }
            Err(reason) => {
                self.browser.notice = Some(reason.into());
                cx.notify();
            }
        }
    }

    fn browser_new_named_tab(
        &mut self,
        thread: &str,
        profile: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        match crate::web_panels::add_named_browser_tab(thread, profile, cx) {
            Ok(tab) => self.browser_after_new_tab(thread, &tab.id, window, cx),
            Err(_) => {
                self.browser.notice = Some(tr!("The Browser profile couldn't be opened.").into());
                cx.notify();
            }
        }
    }

    #[cfg(target_os = "macos")]
    fn browser_clone_tab_to_profile(
        &mut self,
        thread: &str,
        source: &crate::web_panels::BrowserCloneWitness,
        profile: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.thread(cx).is_none_or(|current| current.id != thread) {
            self.browser.notice = Some(
                tr!("The Browser moved to another conversation. Reopen this menu from that tab.")
                    .into(),
            );
            cx.notify();
            return;
        }
        match crate::web_panels::clone_browser_tab_to_profile(thread, source, profile, cx) {
            Ok(tab) => self.browser_after_new_tab(thread, &tab.id, window, cx),
            Err(reason) => {
                self.browser.notice = Some(reason.into());
                cx.notify();
            }
        }
    }

    #[cfg(target_os = "macos")]
    fn browser_new_temporary_tab(
        &mut self,
        thread: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(tab) = crate::web_panels::browser_add_mode(thread, "", true, cx) else {
            self.browser.notice = Some(tr!("The Browser tab limit has been reached").into());
            cx.notify();
            return;
        };
        self.browser_after_new_tab(thread, &tab.id, window, cx);
    }

    fn browser_after_new_tab(
        &mut self,
        thread: &str,
        id: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        crate::web_panels::browser_select(thread, id, cx);
        self.browser_close_find_with(false, cx);
        let tabs = self.browser.ordered_tabs(thread, cx);
        self.browser.set_order(thread, &tabs);
        self.save_browser_lifetime(thread, cx);
        self.browser.notice = None;
        let input = self.browser_address(window, cx);
        input.update(cx, |state, cx| state.focus(window, cx));
        crate::web_panels::keyboard_to_app(window);
        cx.notify();
    }

    /// A new empty tab, its address bar ready to type in. A conversation's
    /// explicit default profile is used when it has one; otherwise this is the
    /// existing normal tab. No existing tab changes context.
    fn browser_new_tab(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        #[cfg(target_os = "macos")]
        {
            let Some(thread) = self.thread(cx) else {
                return;
            };
            match crate::web_panels::default_browser_binding(&thread.id, cx) {
                Ok(Some(binding)) => {
                    let Some(tab) =
                        crate::web_panels::browser_add_named(&thread.id, "", binding, cx)
                    else {
                        self.browser.notice =
                            Some(tr!("The Browser tab limit has been reached").into());
                        cx.notify();
                        return;
                    };
                    self.browser_after_new_tab(&thread.id, &tab.id, window, cx);
                    return;
                }
                Ok(None) => {}
                Err(reason) => {
                    self.browser.notice = Some(reason.into());
                    cx.notify();
                    return;
                }
            }
        }
        self.browser_new_normal_tab(window, cx);
    }

    /// The explicit Normal tab entry always uses the existing normal context,
    /// whatever the conversation's named default is.
    fn browser_new_normal_tab(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(thread) = self.thread(cx) else {
            return;
        };
        let Some(tab) = crate::web_panels::browser_add(&thread.id, "", cx) else {
            self.browser.notice = Some(tr!("The Browser tab limit has been reached").into());
            cx.notify();
            return;
        };
        self.browser_after_new_tab(&thread.id, &tab.id, window, cx);
    }

    /// A second tab on the page showing, as Chrome's Duplicate Tab does.
    fn browser_duplicate_tab(&mut self, cx: &mut Context<Self>) {
        let Some(thread) = self.thread(cx) else {
            return;
        };
        let Some(selected) = crate::web_panels::browser_selected(&thread.id, cx) else {
            return;
        };
        let Some(tab) = crate::web_panels::browser_tab(&thread.id, &selected, cx) else {
            return;
        };
        let url = crate::web_panels::browser_tab_page(&thread.id, &selected, cx)
            .map(|page| page.address())
            .filter(|url| !url.is_empty())
            .unwrap_or(tab.url);
        #[cfg(target_os = "macos")]
        let opened = match tab.binding.clone() {
            Some(binding) => crate::web_panels::browser_add_named(&thread.id, &url, binding, cx),
            None => crate::web_panels::browser_add_mode(&thread.id, &url, tab.isolated, cx),
        };
        #[cfg(not(target_os = "macos"))]
        let opened = crate::web_panels::browser_add_mode(&thread.id, &url, tab.isolated, cx);
        let Some(copy) = opened else {
            self.browser.notice = Some(tr!("The Browser tab limit has been reached").into());
            cx.notify();
            return;
        };
        crate::web_panels::browser_select(&thread.id, &copy.id, cx);
        self.browser_close_find_with(false, cx);
        let tabs = self.browser.ordered_tabs(&thread.id, cx);
        self.browser.set_order(&thread.id, &tabs);
        self.save_browser_lifetime(&thread.id, cx);
        self.browser.notice = None;
        if !tab.isolated {
            self.browser.note_visit(&thread.id, &url, "");
        }
        cx.notify();
    }

    /// The last tab closed in this thread, if there is one, at its address.
    fn browser_reopen_tab(&mut self, cx: &mut Context<Self>) {
        let Some(thread) = self.thread(cx) else {
            return;
        };
        let Some(closed) = self.browser.last_closed(&thread.id) else {
            return;
        };
        #[cfg(target_os = "macos")]
        let opened = match closed.binding.clone() {
            Some(binding) => {
                crate::web_panels::browser_add_named(&thread.id, &closed.url, binding, cx)
            }
            None => crate::web_panels::browser_add(&thread.id, &closed.url, cx),
        };
        #[cfg(not(target_os = "macos"))]
        let opened = crate::web_panels::browser_add(&thread.id, &closed.url, cx);
        let Some(tab) = opened else {
            self.browser.notice = Some(tr!("The Browser tab limit has been reached").into());
            cx.notify();
            return;
        };
        if let Some(list) = self.browser.closed.get_mut(&thread.id) {
            list.pop();
        }
        crate::web_panels::browser_select(&thread.id, &tab.id, cx);
        self.browser_close_find_with(false, cx);
        let tabs = self.browser.ordered_tabs(&thread.id, cx);
        self.browser.set_order(&thread.id, &tabs);
        self.save_browser_lifetime(&thread.id, cx);
        self.browser.notice = None;
        cx.notify();
    }

    /// The human inspector button: open or close CEF's window for exactly the
    /// selected page. Only this menu reaches it; no Runner or page script can.
    fn browser_toggle_inspector(&mut self, thread: &str, id: &str, cx: &mut Context<Self>) {
        // The strip's disabled state is from the last frame. Recheck both the
        // comment picker and the exact selected page at the click itself.
        if self.browser_pick.is_some() {
            self.browser.notice =
                Some(tr!("Finish the page comment before inspecting this page").into());
            cx.notify();
            return;
        }
        if crate::web_panels::browser_selected(thread, cx).as_deref() != Some(id) {
            self.browser.notice = Some(inspector_refusal(
                crate::web_panels::browser_inspector::Refusal::NotSelected,
            ));
            cx.notify();
            return;
        }
        self.browser.notice = match crate::web_panels::browser_toggle_inspector(thread, id, cx) {
            Ok(_) => None,
            Err(reason) => Some(inspector_refusal(reason)),
        };
        cx.notify();
    }

    #[cfg(target_os = "macos")]
    fn browser_open_picture_in_picture(&mut self, thread: &str, id: &str, cx: &mut Context<Self>) {
        if self.browser_pick.is_some() {
            self.browser.notice =
                Some(tr!("Finish the page comment before opening picture in picture").into());
            cx.notify();
            return;
        }
        self.browser.notice = None;
        let Some(witness) = crate::web_panels::browser_picture_in_picture_witness(thread, id, cx)
        else {
            self.browser.notice = Some(picture_in_picture_refusal(
                crate::browser_direct::picture_in_picture::StartRefusal::NotReady,
            ));
            cx.notify();
            return;
        };
        let thread = thread.to_owned();
        let id = id.to_owned();
        let side = cx.entity().downgrade();
        // Opening a window draws its first frame, so it happens after this
        // click's update, as the review and settings windows do.
        cx.defer(move |cx| {
            if let Err(reason) =
                crate::web_panels::browser_open_picture_in_picture(&thread, &id, witness, cx)
            {
                let _ = side.update(cx, |this, cx| {
                    this.browser.notice = Some(picture_in_picture_refusal(reason));
                    cx.notify();
                });
            }
        });
        cx.notify();
    }

    /// One tab closed from its ×; the tab after it (else before) is picked,
    /// so closing never leaves the pane without a page while tabs remain.
    fn browser_close_tab(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) {
        let Some(thread) = self.thread(cx) else {
            return;
        };
        if self.browser.pinned.contains(id) {
            self.browser.notice = Some(tr!("Unpin this Browser tab before closing it").into());
            cx.notify();
            return;
        }
        let tabs = self.browser.ordered_tabs(&thread.id, cx);
        let Some(index) = tabs.iter().position(|tab| tab.id == id) else {
            return;
        };
        let Some(tab) = tabs.get(index).cloned() else {
            return;
        };
        let page = crate::web_panels::browser_tab_page(&thread.id, id, cx);
        self.browser
            .remember_closed(&thread.id, &tab, page.as_ref());
        let selected = crate::web_panels::browser_selected(&thread.id, cx);
        let next = tabs
            .get(index + 1)
            .or_else(|| tabs.get(index.wrapping_sub(1)))
            .filter(|next| next.id != id)
            .map(|next| next.id.clone());
        crate::web_panels::browser_close(&thread.id, id, cx);
        if selected.as_deref() == Some(id) {
            if let Some(next) = next {
                crate::web_panels::browser_select(&thread.id, &next, cx);
            }
        }
        let tabs = self.browser.ordered_tabs(&thread.id, cx);
        self.browser.set_order(&thread.id, &tabs);
        self.save_browser_lifetime(&thread.id, cx);
        if self
            .browser
            .find
            .as_ref()
            .is_some_and(|find| find.tab == id)
        {
            self.browser_close_find(window, cx);
        }
        cx.notify();
    }

    /// × on one tab while others stay: all but the one selected close.
    fn browser_close_other_tabs(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(thread) = self.thread(cx) else {
            return;
        };
        let Some(selected) = crate::web_panels::browser_selected(&thread.id, cx) else {
            return;
        };
        let tabs = self.browser.ordered_tabs(&thread.id, cx);
        for tab in &tabs {
            if tab.id == selected || self.browser.pinned.contains(&tab.id) {
                continue;
            }
            let page = crate::web_panels::browser_tab_page(&thread.id, &tab.id, cx);
            self.browser.remember_closed(&thread.id, tab, page.as_ref());
            crate::web_panels::browser_close(&thread.id, &tab.id, cx);
        }
        let keep: Vec<_> = tabs
            .into_iter()
            .filter(|tab| tab.id == selected || self.browser.pinned.contains(&tab.id))
            .collect();
        self.browser.set_order(&thread.id, &keep);
        self.save_browser_lifetime(&thread.id, cx);
        if self
            .browser
            .find
            .as_ref()
            .is_some_and(|find| find.tab != selected)
        {
            self.browser_close_find(window, cx);
        }
        cx.notify();
    }

    /// The selected tab one place left (`-1`) or right (`1`) in the strip.
    /// The registry keeps the tabs; only the strip's order and its page
    /// selection move, so a drag never reloads a page.
    fn browser_move_tab(&mut self, delta: isize, cx: &mut Context<Self>) {
        let Some(thread) = self.thread(cx) else {
            return;
        };
        let Some(selected) = crate::web_panels::browser_selected(&thread.id, cx) else {
            return;
        };
        let mut tabs = self.browser.ordered_tabs(&thread.id, cx);
        let Some(index) = tabs.iter().position(|tab| tab.id == selected) else {
            return;
        };
        let target = index as isize + delta;
        if target < 0 || target as usize >= tabs.len() {
            return;
        }
        tabs.swap(index, target as usize);
        self.browser.set_order(&thread.id, &tabs);
        crate::web_panels::browser_select(&thread.id, &selected, cx);
        self.save_browser_lifetime(&thread.id, cx);
        cx.notify();
    }

    /// Ctrl-Tab (⇧ for back), or ⌘⇧] and ⌘⇧[.
    fn browser_cycle_tab(&mut self, back: bool, cx: &mut Context<Self>) {
        let Some(thread) = self.thread(cx) else {
            return;
        };
        let tabs = self.browser.ordered_tabs(&thread.id, cx);
        if tabs.len() < 2 {
            return;
        }
        let selected = crate::web_panels::browser_selected(&thread.id, cx);
        let index = selected
            .as_deref()
            .and_then(|id| tabs.iter().position(|tab| tab.id == id))
            .unwrap_or(0);
        let target = if back {
            (index + tabs.len() - 1) % tabs.len()
        } else {
            (index + 1) % tabs.len()
        };
        let id = tabs[target].id.clone();
        crate::web_panels::browser_select(&thread.id, &id, cx);
        self.browser_note_shown(&thread.id, cx);
        self.browser_close_find_with(false, cx);
        self.save_browser_lifetime(&thread.id, cx);
        cx.notify();
    }

    /// The page showing added to this thread's History, if it's a web page.
    fn browser_note_shown(&mut self, thread: &str, cx: &App) {
        let Some(id) = crate::web_panels::browser_selected(thread, cx) else {
            return;
        };
        if crate::web_panels::browser_tab(thread, &id, cx).is_some_and(|tab| tab.isolated) {
            return;
        }
        if let Some(page) = crate::web_panels::browser_tab_page(thread, &id, cx) {
            self.browser
                .note_visit(thread, &page.address(), &page.title());
        }
    }

    fn browser_open_history(&mut self, thread: &str, cx: &mut Context<Self>) {
        self.browser.history_open = !self.browser.history_open;
        if self.browser.history_open {
            self.browser_note_shown(thread, cx);
        }
        cx.notify();
    }

    fn browser_clear_history(&mut self, thread: &str, cx: &mut Context<Self>) {
        self.browser.history.remove(thread);
        cx.notify();
    }

    fn browser_choose_history(&mut self, thread: &str, url: &str, cx: &mut Context<Self>) {
        self.browser.history_open = false;
        self.browser_set_url(thread, url, cx);
        cx.notify();
    }

    fn browser_edit(&mut self, command: &str, cx: &mut Context<Self>) {
        let Some(thread) = self.thread(cx) else {
            return;
        };
        let Some(id) = crate::web_panels::browser_selected(&thread.id, cx) else {
            return;
        };
        if let Some(page) = crate::web_panels::browser_tab_page(&thread.id, &id, cx) {
            page.edit(command);
        }
        cx.notify();
    }

    /// Find in page: the bar over the page, its words picked to type over,
    /// or put in front again if it's up. The page keeps the matches; this
    /// only asks it and reads back how many.
    fn browser_open_find(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(thread) = self.thread(cx) else {
            return;
        };
        let Some(id) = crate::web_panels::browser_selected(&thread.id, cx) else {
            return;
        };
        let Some(page) = crate::web_panels::browser_tab_page(&thread.id, &id, cx) else {
            return;
        };
        if page.loading() {
            return;
        }
        let had_keys = page.has_keyboard();
        if let Some(find) = self.browser.find.as_mut() {
            find.thread = thread.id;
            find.tab = id;
            find.page_had_keys = had_keys;
            find.loads = page.loads();
            find.address = page.address();
            find.identifier = None;
            find.previous_identifier = None;
            find._results = None;
            find.activate_first = false;
        } else {
            let input = cx.new(|cx| InputState::new(window, cx));
            let query = self.browser.find_last_query.clone();
            input.update(cx, |s, cx| s.set_value(query.clone(), window, cx));
            let sub = cx.subscribe_in(&input, window, |this, _, ev: &InputEvent, _, cx| match ev {
                InputEvent::Change => this.browser_find_changed(cx),
                InputEvent::PressEnter { shift, .. } => this.browser_find_step(*shift, cx),
                _ => {}
            });
            self.browser.find = Some(BrowserFind {
                input: input.clone(),
                query,
                active: None,
                total: 0,
                pending: false,
                activate_first: false,
                session: 0,
                thread: thread.id,
                tab: id,
                page_had_keys: had_keys,
                loads: page.loads(),
                address: page.address(),
                identifier: None,
                previous_identifier: None,
                _results: None,
                _sub: sub,
            });
        }
        if let Some(find) = &self.browser.find {
            find.input.update(cx, |s, cx| {
                s.focus(window, cx);
                crate::web_panels::keyboard_to_app(window);
                s.select_all(window, cx);
            });
        }
        self.browser_find_changed(cx);
        cx.notify();
    }

    fn browser_find_changed(&mut self, cx: &mut Context<Self>) {
        let Some(find) = self.browser.find.as_mut() else {
            return;
        };
        let query = find.input.read(cx).value().to_string();
        find.query = query.clone();
        find.active = None;
        find.total = 0;
        let empty = query.is_empty();
        find.pending = !empty;
        find.activate_first = !empty;
        self.browser.find_last_query = query;
        if empty {
            find.session += 1;
            find._results = None;
            self.browser_stop_find(cx);
            cx.notify();
            return;
        }
        self.browser_find_request(true, false, cx);
        cx.notify();
    }

    fn browser_find_step(&mut self, back: bool, cx: &mut Context<Self>) {
        let Some(find) = self.browser.find.as_ref() else {
            return;
        };
        if find.query.is_empty() || find.pending {
            return;
        }
        self.browser_find_request(!back, true, cx);
    }

    /// Ask Chromium to count a new query, then select its first match. For
    /// an existing query, next and previous request a native selection move.
    fn browser_find_request(&mut self, forward: bool, find_match: bool, cx: &mut Context<Self>) {
        let Some(find) = self.browser.find.as_mut() else {
            return;
        };
        find.session += 1;
        find.pending = true;
        find.previous_identifier = find.identifier.take().or(find.previous_identifier);
        find._results = None;
        let (session, query, tab, thread) = (
            find.session,
            find.query.clone(),
            find.tab.clone(),
            find.thread.clone(),
        );
        let Some(page) = crate::web_panels::browser_tab_page(&thread, &tab, cx) else {
            find.pending = false;
            return;
        };
        let results = page.find(&query, forward, false, find_match);
        let task = cx.spawn(async move |this, cx| {
            let mut results = results;
            while let Some(result) = results.next().await {
                if this
                    .update(cx, |this, cx| {
                        this.browser_find_result(session, &tab, result, cx)
                    })
                    .is_err()
                {
                    break;
                }
            }
        });
        find._results = Some(task);
    }

    /// One report from CEF, accepted only for the search and page that asked
    /// for it. An identifier at or before the previous search's is a late
    /// report and changes nothing.
    fn browser_find_result(
        &mut self,
        session: u64,
        tab: &str,
        result: threadbear_web::FindResult,
        cx: &mut Context<Self>,
    ) {
        let Some(find) = self.browser.find.as_mut() else {
            return;
        };
        if find.session != session || find.tab != tab {
            return;
        }
        match find.identifier {
            Some(identifier) if identifier != result.identifier => return,
            None => {
                if find
                    .previous_identifier
                    .is_some_and(|previous| result.identifier <= previous)
                {
                    return;
                }
                find.identifier = Some(result.identifier);
            }
            _ => {}
        }
        find.total = result.count.max(0) as usize;
        find.active = (result.active > 0).then(|| result.active as usize - 1);
        find.pending = !result.final_update;
        if result.final_update
            && std::mem::take(&mut find.activate_first)
            && find.total > 0
            && find.active.is_none()
        {
            self.browser_find_request(true, true, cx);
        }
        cx.notify();
    }

    /// Stops CEF's search on the page, leaving the bar up if it is.
    fn browser_stop_find(&mut self, cx: &mut Context<Self>) {
        let Some(find) = self.browser.find.as_ref() else {
            return;
        };
        let (thread, tab) = (find.thread.clone(), find.tab.clone());
        if let Some(page) = crate::web_panels::browser_tab_page(&thread, &tab, cx) {
            page.stop_finding(true);
        }
    }

    /// Navigation or a closed tab: the page's results are no longer this
    /// document's, so the bar and its listener go without a notify (this runs
    /// while the pane draws).
    fn browser_drop_find(&mut self, cx: &mut Context<Self>) {
        let Some(find) = self.browser.find.take() else {
            return;
        };
        self.browser.find_last_query = find.query.clone();
        if let Some(page) = crate::web_panels::browser_tab_page(&find.thread, &find.tab, cx) {
            page.stop_finding(true);
        }
    }

    fn browser_close_find(&mut self, _window: &mut Window, cx: &mut Context<Self>) {
        self.browser_close_find_with(true, cx);
    }

    fn browser_close_find_dropping(&mut self, cx: &mut Context<Self>) {
        self.browser_close_find_with(true, cx);
    }

    /// The bar goes, CEF's search stops, and the page gets the keyboard back
    /// only if it had it and `restore` says so: a tab switch closes Find
    /// without putting the keyboard back in the page just left.
    fn browser_close_find_with(&mut self, restore: bool, cx: &mut Context<Self>) {
        let Some(find) = self.browser.find.take() else {
            return;
        };
        self.browser.find_last_query = find.query.clone();
        if let Some(page) = crate::web_panels::browser_tab_page(&find.thread, &find.tab, cx) {
            page.stop_finding(true);
            if restore && find.page_had_keys {
                page.try_native_focus();
            }
        }
        cx.notify();
    }

    /// The Browser's own keys, while its strip or toolbar has the focus. The
    /// page's keys stay the page's: a native page with the keyboard never
    /// reaches this (the CEF view owns them), as it shouldn't.
    fn browser_key(
        &mut self,
        ev: &KeyDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let m = ev.keystroke.modifiers;
        let key = ev.keystroke.key.as_str();
        if key == "escape" {
            if self.browser.find.is_some() {
                self.browser_close_find(window, cx);
                return true;
            }
            if self.browser.history_open {
                self.browser.history_open = false;
                cx.notify();
                return true;
            }
            if self.browser.edit_open {
                self.browser.edit_open = false;
                cx.notify();
                return true;
            }
            return false;
        }
        let primary = if cfg!(target_os = "macos") {
            m.platform
        } else {
            m.control
        };
        if m.control && key == "tab" {
            self.browser_cycle_tab(m.shift, cx);
            return true;
        }
        if !primary || m.alt {
            return false;
        }
        match (key, m.shift) {
            ("f", false) => self.browser_open_find(window, cx),
            ("t", false) => self.browser_new_tab(window, cx),
            ("t", true) => self.browser_reopen_tab(cx),
            ("w", false) => {
                let Some(thread) = self.thread(cx) else {
                    return false;
                };
                let Some(id) = crate::web_panels::browser_selected(&thread.id, cx) else {
                    return false;
                };
                self.browser_close_tab(&id, window, cx);
            }
            ("y", false) => {
                let Some(thread) = self.thread(cx) else {
                    return false;
                };
                self.browser_open_history(&thread.id, cx);
            }
            ("d", true) => self.browser_duplicate_tab(cx),
            ("]", true) => self.browser_cycle_tab(false, cx),
            ("[", true) => self.browser_cycle_tab(true, cx),
            _ => return false,
        }
        true
    }

    fn browser_go(
        &mut self,
        input: &Entity<InputState>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(url) = bear::address(&input.read(cx).value()) else {
            return;
        };
        let Some(thread) = self.thread(cx) else {
            return;
        };
        self.browser_close_find(window, cx);
        if self.browser.browser_is_agents(&thread.id, cx) {
            if let Some(model) = model(cx) {
                model.update(cx, |b, cx| b.open(&url, &thread.id, cx));
            }
        } else {
            self.browser_set_url(&thread.id, &url, cx);
        }
        input.update(cx, |s, cx| s.set_value("", window, cx));
        window.blur(cx);
    }

    pub(crate) fn browser_set_url(&mut self, thread: &str, url: &str, cx: &mut Context<Self>) {
        if threadbear_web::site(url).is_none() {
            return;
        }
        self.cancel_browser_note();
        self.browser_close_find_dropping(cx);
        self.browser.agent_tabs.remove(thread);
        if crate::web_panels::navigate_browser(thread, url, cx) {
            self.browser.urls.insert(thread.to_owned(), url.to_owned());
        }
        let isolated = crate::web_panels::browser_selected(thread, cx)
            .and_then(|id| crate::web_panels::browser_tab(thread, &id, cx))
            .is_some_and(|tab| tab.isolated);
        if !isolated {
            self.browser.note_visit(thread, url, "");
        }
        // A shown pin can arrive while the app is updating the side pane.
        // Persist after that update releases the app's thread registry.
        let thread = thread.to_owned();
        let side = cx.entity().downgrade();
        cx.defer(move |cx| {
            let _ = side.update(cx, |side, cx| side.save_browser_lifetime(&thread, cx));
        });
        cx.notify();
    }

    pub(crate) fn browser_show_agents(&mut self, thread: &str) {
        if self.browser_pick.is_none() {
            self.browser.agent_tabs.insert(thread.to_owned());
        }
    }

    pub(crate) fn render_browser_panel(
        &mut self,
        thread: &ThreadSummary,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let agents = self.browser.browser_is_agents(&thread.id, cx);
        if !agents {
            self.restore_browser_lifetime_once(&thread.id, cx);
        }
        if self.browser.quit.is_none() {
            self.browser.quit = Some(cx.on_app_quit(|this, cx| {
                this.save_all_browser_lifetimes(cx);
                async {}
            }));
        }
        let with_bear = model(cx).is_some_and(|b| b.read(cx).available());
        let mut tabs = h_flex().gap(px(5.)).p(px(5.)).flex_none();
        if with_bear {
            for (agent, label, tip) in [
                (false, tr!("Web"), tr!("Browse in Threadbear")),
                (
                    true,
                    tr!("Agent tabs"),
                    tr!("Show the thread's BrowserBear tabs"),
                ),
            ] {
                let thread = thread.id.clone();
                let switch = cx.listener(move |this, _: &ClickEvent, _, cx| {
                    if agent {
                        this.cancel_browser_note();
                        this.browser_show_agents(&thread);
                    } else {
                        this.browser.agent_tabs.remove(&thread);
                        this.browser.urls.entry(thread.clone()).or_default();
                    }
                    cx.notify();
                });
                tabs = tabs.child(
                    PushButton::new(label, label, tip)
                        .small()
                        .disabled(agents == agent)
                        .render(cx, switch),
                );
            }
        }
        let body = if agents {
            self.render_agent_tabs(thread, window, cx)
        } else {
            self.render_browsing(thread, window, cx)
        };
        self.save_browser_lifetime(&thread.id, cx);
        let focus = self.browser.focus(cx);
        v_flex()
            .size_full()
            .when(!agents, |s| {
                s.track_focus(&focus).on_key_down(cx.listener(
                    |this, ev: &KeyDownEvent, window, cx| {
                        if this.browser_key(ev, window, cx) {
                            cx.stop_propagation();
                        }
                    },
                ))
            })
            .when(with_bear, |s| s.child(tabs))
            .child(div().flex_1().min_h_0().child(body))
            .into_any_element()
    }

    fn render_embedded_tabs(
        &mut self,
        thread: &ThreadSummary,
        tabs: &[crate::web_panels::BrowserTab],
        selected: Option<&str>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let focus = self.browser.focus(cx);
        let mut row = h_flex()
            .flex_wrap()
            .items_center()
            .gap(px(4.))
            .px(px(6.))
            .flex_none();
        for (index, tab) in tabs.iter().enumerate() {
            row = row.child(self.render_embedded_tab(&thread.id, tab, index, selected, &focus, cx));
        }
        let full = crate::web_panels::browser_at_capacity(cx);
        let new_tip = if full {
            tr!("The Browser tab limit has been reached")
        } else {
            tr!("New Browser tab")
        };
        let new = cx.listener(move |this, _: &ClickEvent, window, cx| {
            this.cancel_browser_note();
            this.browser_new_tab(window, cx);
        });
        row = row
            .child(
                PushButton::new("browser-new-tab", "+", new_tip)
                    .small()
                    .disabled(full)
                    .render(cx, new),
            )
            .child(self.browser_new_tab_menu(thread, window, cx));
        let last_closed = self.browser.last_closed(&thread.id);
        let reopen_tip = match &last_closed {
            Some(closed) if !closed.title.is_empty() => threadbear_core::trf!(
                "Reopen {title}",
                title = closed.title.chars().take(32).collect::<String>()
            ),
            _ => tr!("Reopen closed tab").to_owned(),
        };
        let reopen_focus = focus.clone();
        let reopen = cx.listener(move |this, _: &ClickEvent, window, cx| {
            window.focus(&reopen_focus, cx);
            crate::web_panels::keyboard_to_app(window);
            this.browser_reopen_tab(cx)
        });
        row = row.child(
            PushButton::new("browser-reopen-tab", tr!("Reopen"), reopen_tip)
                .small()
                .disabled(last_closed.is_none())
                .render(cx, reopen),
        );
        let duplicate_focus = focus.clone();
        let duplicate = cx.listener(move |this, _: &ClickEvent, window, cx| {
            window.focus(&duplicate_focus, cx);
            crate::web_panels::keyboard_to_app(window);
            this.browser_duplicate_tab(cx)
        });
        row = row.child(
            PushButton::new(
                "browser-duplicate-tab",
                tr!("Duplicate"),
                tr!("Open this page in another Browser tab"),
            )
            .small()
            .disabled(full || selected.is_none())
            .render(cx, duplicate),
        );
        let close_focus = focus.clone();
        let close_others = cx.listener(move |this, _: &ClickEvent, window, cx| {
            window.focus(&close_focus, cx);
            crate::web_panels::keyboard_to_app(window);
            this.browser_close_other_tabs(window, cx)
        });
        row = row.child(
            PushButton::new(
                "browser-close-others",
                tr!("Close others"),
                tr!("Close every other Browser tab"),
            )
            .small()
            .disabled(tabs.len() < 2)
            .render(cx, close_others),
        );
        let index = selected.and_then(|id| tabs.iter().position(|tab| tab.id == id));
        let left_focus = focus.clone();
        let left = cx.listener(move |this, _: &ClickEvent, window, cx| {
            window.focus(&left_focus, cx);
            crate::web_panels::keyboard_to_app(window);
            this.browser_move_tab(-1, cx)
        });
        let right_focus = focus.clone();
        let right = cx.listener(move |this, _: &ClickEvent, window, cx| {
            window.focus(&right_focus, cx);
            crate::web_panels::keyboard_to_app(window);
            this.browser_move_tab(1, cx)
        });
        row = row
            .child(
                PushButton::new(
                    "browser-tab-left",
                    tr!("Move left"),
                    tr!("Move this Browser tab left"),
                )
                .small()
                .disabled(index.is_none_or(|at| at == 0))
                .render(cx, left),
            )
            .child(
                PushButton::new(
                    "browser-tab-right",
                    tr!("Move right"),
                    tr!("Move this Browser tab right"),
                )
                .small()
                .disabled(index.is_none_or(|at| at + 1 >= tabs.len()))
                .render(cx, right),
            );
        for action in self.browser_tab_actions(thread, tabs, selected, &focus, cx) {
            row = row.child(action);
        }
        row
    }

    /// The tab bar's tail controls, kept out of `render_embedded_tabs` so the
    /// toolbar stays below Clippy's function-length limit. Each control is
    /// still in the same wrapping row and keeps its previous order.
    fn browser_tab_actions(
        &mut self,
        thread: &ThreadSummary,
        tabs: &[crate::web_panels::BrowserTab],
        selected: Option<&str>,
        focus: &FocusHandle,
        cx: &mut Context<Self>,
    ) -> Vec<AnyElement> {
        let mut actions = Vec::new();
        let pinned = selected.is_some_and(|id| self.browser.pinned.contains(id));
        let pin_thread = thread.id.clone();
        let pin_id = selected.map(str::to_owned);
        let pin_focus = focus.clone();
        let pin = cx.listener(move |this, _: &ClickEvent, window, cx| {
            window.focus(&pin_focus, cx);
            crate::web_panels::keyboard_to_app(window);
            if let Some(id) = &pin_id {
                this.browser.toggle_pin(&pin_thread, id, cx);
                this.save_browser_lifetime(&pin_thread, cx);
            }
        });
        actions.push(
            PushButton::new(
                "browser-pin-tab",
                if pinned { tr!("Unpin") } else { tr!("Pin") },
                if pinned {
                    tr!("Let this Browser tab close again")
                } else {
                    tr!("Keep this Browser tab first and open")
                },
            )
            .small()
            .disabled(selected.is_none())
            .render(cx, pin)
            .into_any_element(),
        );

        if let Some(selected) = selected {
            let state = crate::web_panels::browser_inspector_state(&thread.id, cx);
            let picking = self.browser_pick.is_some();
            let (label, tip) = if picking {
                (
                    tr!("Inspect").to_owned(),
                    tr!("Finish the page comment before inspecting this page").to_owned(),
                )
            } else {
                match &state {
                    Ok(true) => (
                        tr!("Close inspector").to_owned(),
                        tr!("Close the inspector for this Browser page").to_owned(),
                    ),
                    Ok(false) => (
                        tr!("Inspect").to_owned(),
                        tr!("Open the inspector for this Browser page in its own window")
                            .to_owned(),
                    ),
                    Err(reason) => (tr!("Inspect").to_owned(), inspector_refusal(*reason)),
                }
            };
            let open = matches!(&state, Ok(true));
            let inspect_id = selected.to_owned();
            let inspect_thread = thread.id.clone();
            let inspect_focus = focus.clone();
            let inspect = cx.listener(move |this, _: &ClickEvent, window, cx| {
                window.focus(&inspect_focus, cx);
                crate::web_panels::keyboard_to_app(window);
                this.browser_toggle_inspector(&inspect_thread, &inspect_id, cx);
                window.refresh();
            });
            actions.push(
                Button::new("browser-inspect")
                    .icon(crate::icons::symbol("ladybug"))
                    .small()
                    .outline()
                    .selected(open)
                    .tooltip(tip)
                    .accessibility_label(label)
                    .disabled(state.is_err() || picking)
                    .on_click(inspect)
                    .into_any_element(),
            );
        }

        #[cfg(target_os = "macos")]
        if let Some(selected) = selected {
            actions.push(self.browser_site_data_button(&thread.id, selected, focus, cx));
        }

        #[cfg(target_os = "macos")]
        if let Some(selected) = selected {
            let pip_state =
                crate::web_panels::browser_picture_in_picture_state(&thread.id, selected, cx);
            let (label, tip) = match &pip_state {
                Ok(()) => (
                    tr!("Picture in picture").to_owned(),
                    tr!("Show a sampled picture of this Browser page in a small floating window")
                        .to_owned(),
                ),
                Err(reason) => (
                    tr!("Picture in picture").to_owned(),
                    picture_in_picture_refusal(*reason),
                ),
            };
            let picture_id = selected.to_owned();
            let picture_thread = thread.id.clone();
            // This is a person's explicit button action. Starting PiP must not
            // ask GPUI/AppKit for focus or reclaim the source page's keyboard;
            // an already focused button still activates from the keyboard.
            let picture = cx.listener(move |this, _: &ClickEvent, _, cx| {
                this.browser_open_picture_in_picture(&picture_thread, &picture_id, cx);
            });
            actions.push(
                Button::new("browser-picture-in-picture")
                    .icon(crate::icons::symbol("picture.in.picture"))
                    .small()
                    .outline()
                    .tooltip(tip)
                    .accessibility_label(label)
                    .disabled(pip_state.is_err())
                    .on_click(picture)
                    .into_any_element(),
            );
        }

        if let Some(selected) = selected {
            if let Some(tab) = tabs
                .iter()
                .find(|tab| tab.id == selected && !tab.url.is_empty())
            {
                let control = tab.control.clone();
                let human = control.human.get();
                let (label, tip) = if human {
                    (
                        tr!("Return to agent"),
                        tr!("Let the agent resume this Browser tab"),
                    )
                } else {
                    (
                        tr!("Take control"),
                        tr!("Pause agent actions on this Browser tab"),
                    )
                };
                actions.push(
                    PushButton::new("browser-tab-control", label, tip)
                        .small()
                        .disabled(human && control.mutating())
                        .render(cx, move |_, window, _| {
                            control.set_human(!human);
                            window.refresh();
                        })
                        .into_any_element(),
                );
            }
        }
        actions
    }

    /// The one site-data button. Its state is the same exact plan the dialog
    /// and command recheck; a confirmation or command already in flight
    /// disables it.
    #[cfg(target_os = "macos")]
    fn browser_site_data_button(
        &mut self,
        thread: &str,
        selected: &str,
        focus: &FocusHandle,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let state = crate::web_panels::site_data_button_plan(thread, selected, cx);
        let (label, tip) = match &state {
            Ok(_) => (
                tr!("Reset site data for this page"),
                tr!("Reset this page's Browser site data"),
            ),
            Err(reason) => (
                tr!("Reset site data for this page"),
                site_data_refusal(*reason),
            ),
        };
        let reset_id = selected.to_owned();
        let reset_thread = thread.to_owned();
        let reset_focus = focus.clone();
        let reset = cx.listener(move |this, _: &ClickEvent, window, cx| {
            window.focus(&reset_focus, cx);
            crate::web_panels::keyboard_to_app(window);
            this.browser_site_data_dialog(&reset_thread, &reset_id, window, cx);
        });
        Button::new("browser-reset-site-data")
            .icon(crate::icons::symbol("trash"))
            .small()
            .outline()
            .tooltip(tip)
            .accessibility_label(label)
            .disabled(state.is_err())
            .on_click(reset)
            .into_any_element()
    }

    fn render_embedded_tab(
        &self,
        thread_id: &str,
        tab: &crate::web_panels::BrowserTab,
        index: usize,
        selected: Option<&str>,
        focus: &FocusHandle,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let page = crate::web_panels::browser_tab_page(thread_id, &tab.id, cx);
        let title = page.map(|p| p.title()).filter(|title| !title.is_empty());
        let title = title.unwrap_or_else(|| format!("{} {}", tr!("Tab"), index + 1));
        let title = title.chars().take(32).collect::<String>();
        let (thread_id, id) = (thread_id.to_owned(), tab.id.clone());
        let select_focus = focus.clone();
        let select = cx.listener(move |this, _: &ClickEvent, window, cx| {
            window.focus(&select_focus, cx);
            crate::web_panels::keyboard_to_app(window);
            this.cancel_browser_note();
            crate::web_panels::browser_select(&thread_id, &id, cx);
            this.browser_note_shown(&thread_id, cx);
            this.browser_close_find_with(false, cx);
            this.save_browser_lifetime(&thread_id, cx);
            cx.notify();
        });
        let (close_key, close_id) = (format!("browser-close-{}", tab.id), tab.id.clone());
        let show_tip = threadbear_core::trf!("Show Browser tab {title}", title = title);
        let close_tip = threadbear_core::trf!("Close Browser tab {title}", title = title);
        let pinned = self.browser.pinned.contains(&tab.id);
        let close = cx.listener(move |this, _: &ClickEvent, window, cx| {
            this.cancel_browser_note();
            this.browser_close_tab(&close_id, window, cx);
        });
        h_flex()
            .flex_none()
            .items_center()
            .gap(px(1.))
            .child(
                PushButton::new(tab.id.clone(), title, show_tip)
                    .small()
                    .disabled(selected == Some(tab.id.as_str()))
                    .render(cx, select),
            )
            .child(
                PushButton::new(close_key, "×", close_tip)
                    .small()
                    .disabled(pinned)
                    .render(cx, close),
            )
    }

    fn render_browser_controls(
        &self,
        thread: &ThreadSummary,
        page: Option<&Rc<threadbear_web::PanelPage>>,
        selected: Option<&str>,
        url: String,
        focus: FocusHandle,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let page = page.cloned();
        let has_page = page.is_some();
        let can_find = page.as_ref().is_some_and(|page| !page.loading());
        let chrome = url.clone();
        let find =
            cx.listener(|this, _: &ClickEvent, window, cx| this.browser_open_find(window, cx));
        let history_thread = thread.id.clone();
        let history_focus = focus.clone();
        let history = cx.listener(move |this, _: &ClickEvent, window, cx| {
            window.focus(&history_focus, cx);
            crate::web_panels::keyboard_to_app(window);
            this.browser_open_history(&history_thread, cx)
        });
        let edit = cx.listener(move |this, _: &ClickEvent, window, cx| {
            window.focus(&focus, cx);
            crate::web_panels::keyboard_to_app(window);
            this.browser.edit_open = !this.browser.edit_open;
            cx.notify();
        });
        h_flex()
            .flex_wrap()
            .gap(px(4.))
            .px(px(6.))
            .pb(px(6.))
            .flex_none()
            .when_some(page, |row, page| {
                let back = page.clone();
                let forward = page.clone();
                let control = selected
                    .and_then(|id| crate::web_panels::browser_tab(&thread.id, id, cx))
                    .map(|tab| tab.control);
                let before_back = control.clone();
                let before_forward = control.clone();
                let can_back = back.can_go_back();
                let can_forward = forward.can_go_forward();
                let back_click = cx.listener(move |this, _, _, cx| {
                    this.browser_close_find_with(false, cx);
                    if let Some(control) = &before_back {
                        control.invalidate();
                    }
                    back.go_back();
                });
                let forward_click = cx.listener(move |this, _, _, cx| {
                    this.browser_close_find_with(false, cx);
                    if let Some(control) = &before_forward {
                        control.invalidate();
                    }
                    forward.go_forward();
                });
                row.child(
                    PushButton::new("browser-back", tr!("Back"), tr!("Go back"))
                        .small()
                        .disabled(!can_back)
                        .render(cx, back_click),
                )
                .child(
                    PushButton::new("browser-forward", tr!("Forward"), tr!("Go forward"))
                        .small()
                        .disabled(!can_forward)
                        .render(cx, forward_click),
                )
                .when(page.loading(), |row| {
                    let stop_page = page.clone();
                    let stop_control = control.clone();
                    row.child(
                        PushButton::new("browser-stop", tr!("Stop"), tr!("Stop loading this page"))
                            .small()
                            .render(cx, move |_, _, _| {
                                if let Some(control) = &stop_control {
                                    control.invalidate();
                                }
                                // DevTools' own stop: no navigation is left half done.
                                drop(stop_page.devtools("Page.stopLoading", json!({})));
                            }),
                    )
                })
                .child({
                    let reload_page = page.clone();
                    let reload_control = control.clone();
                    let reload_click = cx.listener(move |this, _, _, cx| {
                        this.browser_close_find_with(false, cx);
                        if let Some(control) = &reload_control {
                            control.invalidate();
                        }
                        reload_page.reload_current();
                    });
                    PushButton::new("browser-reload", tr!("Reload"), tr!("Reload this page"))
                        .small()
                        .render(cx, reload_click)
                })
                .when(!page.loading(), |row| {
                    let hard_page = page.clone();
                    let hard_control = control.clone();
                    row.child(
                        PushButton::new(
                            "browser-hard-reload",
                            tr!("Hard reload"),
                            tr!("Reload this page without its cache"),
                        )
                        .small()
                        .render(cx, move |_, _, _| {
                            if let Some(control) = &hard_control {
                                control.invalidate();
                            }
                            drop(hard_page.devtools("Page.reload", json!({ "ignoreCache": true })));
                        }),
                    )
                })
            })
            .child(
                PushButton::new(
                    "browser-find",
                    tr!("Find"),
                    if can_find {
                        tr!("Find in this page")
                    } else if has_page {
                        tr!("Wait for the page to finish loading")
                    } else {
                        tr!("Open a page first")
                    },
                )
                .small()
                .disabled(!can_find)
                .render(cx, find),
            )
            .child(
                PushButton::new(
                    "browser-history",
                    tr!("History"),
                    tr!("Pages this thread's Browser has visited"),
                )
                .small()
                .render(cx, history),
            )
            .child(
                PushButton::new(
                    "browser-edit",
                    tr!("Edit"),
                    if has_page {
                        tr!("Cut, copy, paste and select in this page")
                    } else {
                        tr!("Open a page first")
                    },
                )
                .small()
                .disabled(!has_page)
                .render(cx, edit),
            )
            .when(!url.is_empty(), |row| {
                row.child(
                    PushButton::new(
                        "browser-external",
                        tr!("Open in browser"),
                        tr!("Open this URL in your external browser"),
                    )
                    .small()
                    .render(cx, move |_, _, cx| {
                        crate::open_gate::open_web(&url, cx);
                    }),
                )
            })
            .when(
                !chrome.is_empty()
                    && crate::open_gate::can_open_chrome()
                    && crate::reply_links::browser_name().as_deref() != Some("Google Chrome"),
                |row| {
                    row.child(
                        PushButton::new(
                            "browser-chrome",
                            "Chrome",
                            tr!("Open this URL in Google Chrome"),
                        )
                        .small()
                        .render(cx, move |_, _, cx| {
                            crate::open_gate::open_chrome(&chrome, cx)
                        }),
                    )
                },
            )
            .into_any_element()
    }

    fn render_browsing(
        &mut self,
        thread: &ThreadSummary,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let p = palette(cx);
        let pane_focus = self.browser.focus(cx);
        let selected = crate::web_panels::browser_selected(&thread.id, cx);
        let tabs = self.browser.ordered_tabs(&thread.id, cx);
        let page = crate::web_panels::browser_page(&thread.id, cx);
        self.browser_note_shown(&thread.id, cx);
        // A page that navigated itself has a new document: the old CEF find
        // result is not its own, so the bar goes before it draws.
        let moved = self.browser.find.as_ref().is_some_and(|find| {
            selected.as_deref() == Some(find.tab.as_str())
                && page.as_ref().is_some_and(|page| {
                    page.loads() != find.loads || page.address() != find.address
                })
        });
        if moved {
            self.browser_drop_find(cx);
        }
        let stored = tabs
            .iter()
            .find(|tab| Some(&tab.id) == selected.as_ref())
            .map(|tab| tab.url.clone())
            .unwrap_or_default();
        let url = page
            .as_ref()
            .map(|p| p.address())
            .filter(|a| !a.is_empty())
            .unwrap_or_else(|| stored.clone());
        let tab_row = self.render_embedded_tabs(thread, &tabs, selected.as_deref(), window, cx);
        let input = self.browser_address(window, cx);
        input.update(cx, |s, cx| {
            s.set_placeholder(
                if url.is_empty() {
                    tr!("Enter a URL or search").to_owned()
                } else {
                    url.clone()
                },
                window,
                cx,
            )
        });
        let address_input = input.clone();
        let address_keys = cx.listener(move |this, ev: &KeyDownEvent, window, cx| {
            if ev.keystroke.key == "escape" {
                this.browser_address_escape(&address_input, window, cx);
                cx.stop_propagation();
            }
        });
        let bar = h_flex().gap(px(5.)).p(px(6.)).flex_none().child(
            div()
                .flex_1()
                .min_w_0()
                .bg(p.hover)
                .rounded(px(6.))
                .on_key_down(address_keys)
                .child(
                    Input::new(&input)
                        .appearance(false)
                        .small()
                        .text_size(px(style::size::LABEL)),
                ),
        );
        let buttons = self.render_browser_controls(
            thread,
            page.as_ref(),
            selected.as_deref(),
            url,
            pane_focus,
            cx,
        );
        let history_view = if self.browser.history_open {
            Some(self.render_browser_history(thread, cx))
        } else {
            None
        };
        let edit_row = if self.browser.edit_open {
            Some(self.render_browser_edit_row(cx))
        } else {
            None
        };
        let find_bar = self.render_browser_find_bar(cx);
        let notice = self.browser.notice.clone();
        let main = self
            .app
            .upgrade()
            .is_some_and(|app| app.read(cx).main_window == window.window_handle());
        self.sync_browser_note(&thread.id, cx);
        let note_toolbar = self.render_browser_note_toolbar(cx);
        let note_overlay = self.render_browser_note_overlay(cx);
        let note_error = self.browser_note_error;
        let note_buttons = if page.as_ref().is_some_and(|p| !p.loading()) && note_toolbar.is_none()
        {
            let attaching = self.browser_pick.is_some();
            let element = cx.listener(|this, _: &ClickEvent, window, cx| {
                this.start_browser_note(true, window, cx)
            });
            let region = cx.listener(|this, _: &ClickEvent, window, cx| {
                this.start_browser_note(false, window, cx)
            });
            Some(
                h_flex()
                    .gap(px(5.))
                    .px(px(6.))
                    .pb(px(6.))
                    .flex_none()
                    .child(
                        PushButton::new(
                            "browser-comment-element",
                            tr!("Pick element"),
                            tr!("Mark an element for this thread"),
                        )
                        .small()
                        .disabled(attaching)
                        .render(cx, element),
                    )
                    .child(
                        PushButton::new(
                            "browser-comment-area",
                            tr!("Select area"),
                            tr!("Mark a region for this thread"),
                        )
                        .small()
                        .disabled(attaching)
                        .render(cx, region),
                    ),
            )
        } else {
            None
        };
        let body = if stored.is_empty() {
            crate::files::pane_note(
                tr!("Enter an address to open a page beside the conversation."),
                p,
            )
            .into_any_element()
        } else {
            crate::web_panels::browser_view(&thread.id, &stored, main, window, cx)
        };
        v_flex()
            .size_full()
            .child(tab_row)
            .when_some(notice, |d, notice| {
                d.child(
                    div()
                        .px(px(6.))
                        .text_size(px(style::size::LABEL))
                        .text_color(p.failed)
                        .child(notice),
                )
            })
            .child(bar)
            .child(buttons)
            .children(edit_row)
            .children(history_view)
            .children(find_bar)
            .children(note_buttons)
            .children(note_toolbar)
            .when_some(note_error.filter(|_| note_overlay.is_none()), |d, error| {
                d.child(div().px(px(6.)).text_color(p.failed).child(error))
            })
            .child(
                div()
                    .relative()
                    .flex_1()
                    .min_h_0()
                    .child(body)
                    .children(note_overlay),
            )
            .into_any_element()
    }

    /// The pages this thread's Browser has visited, newest first, with a way
    /// to clear them. Kept in this pane only, as the tabs themselves are.
    fn render_browser_history(
        &mut self,
        thread: &ThreadSummary,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let p = palette(cx);
        let visits = self
            .browser
            .history
            .get(&thread.id)
            .cloned()
            .unwrap_or_default();
        let empty = visits.is_empty();
        let mut list = v_flex().gap(px(2.));
        for (index, visit) in visits.iter().rev().take(12).enumerate() {
            let (thread_id, url) = (thread.id.clone(), visit.url.clone());
            let open = cx.listener(move |this, _: &ClickEvent, _, cx| {
                this.browser_choose_history(&thread_id, &url, cx)
            });
            let host = browser_host(&visit.url);
            let label = if visit.title.is_empty() {
                host
            } else {
                format!(
                    "{} ({host})",
                    visit.title.chars().take(40).collect::<String>()
                )
            };
            list = list.child(
                PushButton::new(
                    format!("browser-history-{index}"),
                    label,
                    threadbear_core::trf!("Open {url}", url = visit.url),
                )
                .small()
                .render(cx, open),
            );
        }
        let clear_thread = thread.id.clone();
        let clear = cx.listener(move |this, _: &ClickEvent, _, cx| {
            this.browser_clear_history(&clear_thread, cx)
        });
        let close = cx.listener(|this, _: &ClickEvent, _, cx| {
            this.browser.history_open = false;
            cx.notify();
        });
        let body: AnyElement = if empty {
            crate::files::pane_note(tr!("Pages this thread's Browser visits show up here."), p)
                .into_any_element()
        } else {
            with_scroll_bar(
                div()
                    .id("browser-history")
                    .max_h(px(160.))
                    .overflow_y_scroll()
                    .p(px(4.))
                    .child(list),
                &self.browser.history_scroll,
                "browser-history-bar",
            )
            .into_any_element()
        };
        v_flex()
            .flex_none()
            .border_t_1()
            .border_color(style::primary_opacity(cx, 0.08))
            .child(
                h_flex()
                    .items_center()
                    .gap(px(4.))
                    .px(px(6.))
                    .py(px(4.))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .text_size(px(style::size::LABEL))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(p.fg)
                            .child(tr!("History")),
                    )
                    .child(
                        PushButton::new(
                            "browser-history-clear",
                            tr!("Clear"),
                            tr!("Forget the pages this thread's Browser visited"),
                        )
                        .small()
                        .disabled(empty)
                        .render(cx, clear),
                    )
                    .child(
                        PushButton::new(
                            "browser-history-close",
                            tr!(context "closes Browser history", "Close"),
                            tr!("Close Browser history"),
                        )
                        .small()
                        .render(cx, close),
                    ),
            )
            .child(body)
            .into_any_element()
    }

    /// Cut, Copy, Paste and the rest, through the page's own editing commands
    /// (the same ones the app's Edit menu and keys use while a page has the
    /// keyboard). The page keeps its selection; only the command runs.
    fn render_browser_edit_row(&self, cx: &mut Context<Self>) -> AnyElement {
        let mut row = h_flex()
            .flex_wrap()
            .gap(px(4.))
            .px(px(6.))
            .pb(px(6.))
            .flex_none();
        for (command, label, tip) in [
            ("cut", tr!("Cut"), tr!("Cut the page's selection")),
            ("copy", tr!("Copy"), tr!("Copy the page's selection")),
            ("paste", tr!("Paste"), tr!("Paste into the page")),
            (
                "selectAll",
                tr!("Select all"),
                tr!("Select everything in the page"),
            ),
            ("undo", tr!("Undo"), tr!("Undo in the page")),
            ("redo", tr!("Redo"), tr!("Redo in the page")),
        ] {
            let command = command.to_owned();
            let click_command = command.clone();
            let edit = cx.listener(move |this, _: &ClickEvent, _, cx| {
                this.browser_edit(&click_command, cx);
            });
            row = row.child(
                PushButton::new(format!("browser-edit-{command}"), label, tip)
                    .small()
                    .render(cx, edit),
            );
        }
        row.into_any_element()
    }

    /// The Find bar over the page, when it's up.
    fn render_browser_find_bar(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let find = self.browser.find.as_ref()?;
        let count = if find.pending {
            tr!("Searching…").to_owned()
        } else {
            core_find::count_label(&find.query, find.active, find.total)
        };
        let pane = cx.weak_entity();
        let step = pane.clone();
        let bar = crate::file_find::find_bar(
            &find.input,
            count,
            find.total > 0,
            Rc::new(move |back, _window, cx: &mut App| {
                step.update(cx, |this, cx| this.browser_find_step(back, cx))
                    .ok();
            }),
            Rc::new(move |window, cx: &mut App| {
                pane.update(cx, |this, cx| this.browser_close_find(window, cx))
                    .ok();
            }),
            cx,
        );
        let escape = cx.listener(|this, ev: &KeyDownEvent, window, cx| {
            if ev.keystroke.key == "escape" {
                this.browser_close_find(window, cx);
                cx.stop_propagation();
            }
        });
        Some(
            div()
                .flex_none()
                .on_key_down(escape)
                .child(bar)
                .into_any_element(),
        )
    }

    /// The existing BrowserBear view for the agents' tabs.
    fn render_agent_tabs(
        &mut self,
        thread: &ThreadSummary,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let p = palette(cx);
        let Some(model) = model(cx) else {
            return crate::files::pane_note("BrowserBear isn't running.", p).into_any_element();
        };
        let b = model.read(cx);
        let tabs = b.tabs_for(&thread.id);
        let (available, opening, browser_name, error) = (
            b.available(),
            b.pending.contains(OPENING_KEY),
            b.browser_name.clone(),
            b.error.clone(),
        );
        let input = self.browser_address(window, cx);
        input.update(cx, |s, cx| {
            s.set_placeholder(
                threadbear_core::trf!("Open a page in {browser_name}", browser_name = browser_name),
                window,
                cx,
            )
        });
        let field = div()
            .flex_1()
            .min_w_0()
            .px(px(8.))
            .py(px(2.))
            .rounded(px(6.))
            .bg(p.hover)
            .child(
                Input::new(&input)
                    .appearance(false)
                    .small()
                    .disabled(!available || opening)
                    .text_size(px(style::size::LABEL)),
            );
        let bar = h_flex()
            .flex_none()
            .items_center()
            .gap(px(6.))
            .px(px(10.))
            .py(px(6.))
            .child(field)
            .when(opening, |s| {
                s.child(Spinner::new().color(p.secondary).with_size(px(11.)))
            });
        let mut pane = v_flex().size_full().child(bar);
        if tabs.is_empty() {
            return pane
                .child(crate::files::pane_note(
                    &bear::empty_note(error.as_deref(), available),
                    p,
                ))
                .into_any_element();
        }
        let rows: Vec<AnyElement> = tabs
            .iter()
            .map(|tab| self.browser_row(tab, &thread.id, &browser_name, &model, cx))
            .collect();
        let pages = div()
            .id("browser-pages")
            .overflow_y_scroll()
            .child(v_flex().gap(px(8.)).p(px(10.)).children(rows));
        pane = pane.child(
            with_scroll_bar(pages, &self.browser.scroll, "browser-pages-bar")
                .flex_1()
                .min_h_0(),
        );
        if let Some(error) = error {
            pane = pane.child(
                div()
                    .flex_none()
                    .p(px(6.))
                    .text_size(px(style::size::LABEL))
                    .text_color(p.secondary)
                    .child(error),
            );
        }
        pane.into_any_element()
    }

    /// One page: its still, what it is, what the agent's doing in it, and the
    /// buttons under them, so a narrow pane never cuts a button's name short.
    fn browser_row(
        &self,
        tab: &AgentTab,
        thread: &str,
        browser_name: &str,
        model: &Entity<AgentBrowser>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let p = palette(cx);
        let b = model.read(cx);
        let yours = tab.yours();
        let amber = style::needs_you(cx);
        let dot = if yours {
            Some(amber)
        } else if tab.working() {
            Some(style::tick_green(cx))
        } else {
            None
        };
        let still = b.stills.get(&tab.id()).cloned();
        let (w, h) = (STILL_WIDTH, STILL_WIDTH * 0.62);
        let picture = div()
            .flex_none()
            .w(px(w))
            .h(px(h))
            .rounded(px(5.))
            .overflow_hidden()
            .bg(style::primary_opacity(cx, 0.06))
            .flex()
            .items_center()
            .justify_center();
        let picture = match still {
            Some(still) => tipped_as(
                picture
                    .id(SharedString::from(format!("browser-still-{}", tab.id())))
                    .child(
                        // Through the picture budget (fit_picture.rs): a new
                        // still every few seconds, and GPUI's own cache would
                        // keep every old one's pixels.
                        img(crate::fit_picture::bytes_source(still.image))
                            .size_full()
                            .object_fit(ObjectFit::Cover),
                    ),
                still_tip(still.at),
                gpui_kit::Role::Image,
            )
            .into_any_element(),
            None => picture
                .child(icon("globe", 16., p.faint))
                .into_any_element(),
        };
        let mut words = v_flex().flex_1().min_w_0().gap(px(3.)).child(
            h_flex()
                .items_center()
                .gap(px(6.))
                .when_some(dot, |s, c| {
                    s.child(div().flex_none().size(px(7.)).rounded_full().bg(c))
                })
                .child(
                    div()
                        .min_w_0()
                        .line_clamp(2)
                        .overflow_hidden()
                        .text_ellipsis()
                        .text_size(px(style::size::LABEL))
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(p.fg)
                        .child(tab.shown_title()),
                ),
        );
        words = words.child(
            div()
                .truncate()
                .text_size(px(style::size::LABEL))
                .text_color(p.secondary)
                .child(tab.host()),
        );
        if let (true, Some(action)) = (tab.working(), &tab.action) {
            words = words.child(
                div()
                    .truncate()
                    .text_size(px(style::size::LABEL))
                    .text_color(p.secondary)
                    .child(action.clone()),
            );
        }
        let (show_tab, show_thread, show_model) = (tab.clone(), thread.to_owned(), model.clone());
        let show = PushButton::new(
            SharedString::from(format!("browser-show-{}", tab.id())),
            tr!("Show window"),
            threadbear_core::trf!(
                "Bring this page's window to the front, in {browser}",
                browser = tab.place(browser_name)
            ),
        )
        .small()
        .busy(b.pending.contains(&pending_key("panelShow", tab)))
        .render(cx, move |_, _, cx| {
            show_model.update(cx, |b, cx| b.show(&show_tab, &show_thread, cx))
        });
        let mut buttons = h_flex().gap(px(6.)).child(show);
        if yours {
            let (done_tab, done_model) = (tab.clone(), model.clone());
            buttons = buttons.child(
                PushButton::new(
                    SharedString::from(format!("browser-done-{}", tab.id())),
                    tr!("Done"),
                    tr!("Tell the agent you've finished here"),
                )
                .small()
                .busy(b.pending.contains(&pending_key("markDone", tab)))
                .render(cx, move |_, _, cx| {
                    done_model.update(cx, |b, cx| b.done(&done_tab, cx))
                }),
            );
        }
        let edge = if yours {
            amber.opacity(0.6)
        } else {
            style::primary_opacity(cx, 0.08)
        };
        v_flex()
            .gap(px(8.))
            .p(px(8.))
            .rounded(px(8.))
            .border_1()
            .border_color(edge)
            .child(
                h_flex()
                    .items_start()
                    .gap(px(10.))
                    .child(picture)
                    .child(words),
            )
            .child(buttons)
            .into_any_element()
    }

    /// What the dump says of the pane: each page as a line.
    #[cfg(feature = "automation")]
    pub(crate) fn fill_browser_dump(
        &self,
        pane: &mut serde_json::Map<String, Value>,
        thread: &ThreadSummary,
        cx: &App,
    ) {
        if !self.browser.browser_is_agents(&thread.id, cx) {
            let tabs = self.browser.shown_tabs(&thread.id, cx);
            let selected = crate::web_panels::browser_selected(&thread.id, cx);
            let rows: Vec<Value> = tabs
                .iter()
                .map(|tab| {
                    let page = crate::web_panels::browser_tab_page(&thread.id, &tab.id, cx);
                    json!({
                        "id": tab.id,
                        "title": page.as_ref().map(|p| p.title()).filter(|title| !title.is_empty()).unwrap_or_else(|| tab.url.clone()),
                        "url": page.as_ref().map(|p| p.address()).filter(|url| !url.is_empty()).unwrap_or_else(|| tab.url.clone()),
                        "loading": page.as_ref().map_or(true, |p| p.loading()),
                        "selected": selected.as_deref() == Some(tab.id.as_str()),
                        "pinned": self.browser.pinned.contains(&tab.id),
                        "profile": tab.profile_id().map(|profile| profile.as_str()),
                    })
                })
                .collect();
            pane.insert("tabs".into(), json!(rows));
            pane.insert("selectedTab".into(), json!(selected));
            pane.insert(
                "closedTabs".into(),
                json!(self.browser.closed.get(&thread.id).map_or(0, Vec::len)),
            );
            pane.insert(
                "history".into(),
                json!(self
                    .browser
                    .history
                    .get(&thread.id)
                    .map(|visits| visits
                        .iter()
                        .map(|visit| json!({ "title": visit.title, "url": visit.url }))
                        .collect::<Vec<_>>())
                    .unwrap_or_default()),
            );
            pane.insert("historyOpen".into(), json!(self.browser.history_open));
            pane.insert("editOpen".into(), json!(self.browser.edit_open));
            if let Some(notice) = &self.browser.notice {
                pane.insert("notice".into(), json!(notice));
            }
            if let Some(find) = &self.browser.find {
                pane.insert(
                    "find".into(),
                    json!(if find.pending {
                        "Searching…".to_owned()
                    } else {
                        core_find::dump_line(&find.query, find.active, find.total)
                    }),
                );
            }
            pane.insert(
                "browserUrl".into(),
                json!(selected
                    .and_then(|id| crate::web_panels::browser_tab(&thread.id, &id, cx))
                    .map(|tab| tab.url)),
            );
            // What the human inspector menu shows. This reads CEF's open
            // state only; it never opens the window, so the specs can ask
            // without taking the screen.
            let inspector = crate::web_panels::browser_inspector_state(&thread.id, cx);
            pane.insert("inspectable".into(), json!(inspector.is_ok()));
            pane.insert(
                "inspectorOpen".into(),
                json!(matches!(&inspector, Ok(true))),
            );
            if let Err(reason) = &inspector {
                pane.insert("inspectRefusal".into(), json!(reason.name()));
            }
            pane.insert("pick".into(), self.browser_note_dump(&thread.id, cx));
            return;
        }
        let Some(model) = model(cx) else { return };
        let b = model.read(cx);
        let tabs = b.tabs_for(&thread.id);
        if tabs.is_empty() {
            pane.insert(
                "empty".into(),
                json!(bear::empty_note(b.error.as_deref(), b.available())),
            );
            return;
        }
        let rows: Vec<Value> = tabs
            .iter()
            .map(|t| {
                let mut buttons = vec!["Show window"];
                if t.yours() {
                    buttons.push(tr!("Done"));
                }
                json!({ "title": t.shown_title(), "host": t.host(), "state": t.state, "action": t.working().then(|| t.action.clone()).flatten(), "buttons": buttons, "still": b.stills.contains_key(&t.id()) })
            })
            .collect();
        pane.insert("pages".into(), json!(rows));
        if let Some(error) = &b.error {
            pane.insert("error".into(), json!(error));
        }
    }
}

/// "As the page looked 2 minutes ago".
fn still_tip(at: Option<f64>) -> String {
    let Some(at) = at else {
        return tr!("As the page looked lately").into();
    };
    let ago = ((crate::now_ms() as f64 - at) / 1000.).max(0.);
    let when = match ago as u64 {
        0..=9 => tr!("just now").to_owned(),
        s @ 10..=59 => threadbear_core::trf!("{seconds} seconds ago", seconds = s),
        60..=119 => tr!("a minute ago").to_owned(),
        s @ 120..=7199 => threadbear_core::trf!("{minutes} minutes ago", minutes = s / 60),
        s => threadbear_core::trf!("{hours} hours ago", hours = s / 3600),
    };
    threadbear_core::trf!("As the page looked {when}", when = when)
}

/// Why picture in picture is closed or disabled, in words the pane shows.
#[cfg(target_os = "macos")]
fn picture_in_picture_refusal(
    reason: crate::browser_direct::picture_in_picture::StartRefusal,
) -> String {
    use crate::browser_direct::picture_in_picture::StartRefusal;
    match reason {
        StartRefusal::Closed => tr!("This Browser tab is closed.").into(),
        StartRefusal::Protected => {
            tr!("Wait until this Browser page is free before showing it in picture in picture.")
                .into()
        }
        StartRefusal::Loading => tr!("Wait for this Browser page to finish loading.").into(),
        StartRefusal::NotWeb => {
            tr!("Only a web page in a Browser tab can be shown in picture in picture.").into()
        }
        StartRefusal::Busy => tr!("Wait for the Browser to finish its current action.").into(),
        StartRefusal::InvalidOwner => tr!("This Browser page is unavailable.").into(),
        StartRefusal::NotSelected => tr!("This Browser tab isn't the one on show.").into(),
        StartRefusal::NotReady => {
            tr!("Wait for this Browser page to open before showing it in picture in picture.")
                .into()
        }
        StartRefusal::Changed => {
            tr!("That Browser page changed before picture in picture could open.").into()
        }
        StartRefusal::DocumentUnavailable => {
            tr!("This Browser page can't be shown in picture in picture.").into()
        }
        StartRefusal::Unavailable => {
            tr!("This Browser page couldn't be shown in picture in picture.").into()
        }
        StartRefusal::WindowOpen => tr!("The picture-in-picture window could not open.").into(),
    }
}

/// Why a site-data reset is closed or disabled, in words the pane shows.
#[cfg(target_os = "macos")]
fn site_data_refusal(reason: crate::web_panels::site_data::Refusal) -> String {
    use crate::web_panels::site_data::Refusal;
    match reason {
        Refusal::RuntimeUnavailable => tr!("The web runtime isn't available.").into(),
        Refusal::NoSuchTab => tr!("Choose a Browser tab first.").into(),
        Refusal::NotSelected => tr!("This Browser tab isn't the one on show.").into(),
        Refusal::Closed => tr!("This Browser tab is closed.").into(),
        Refusal::NotReady => tr!("Wait for this Browser page to finish loading.").into(),
        Refusal::NotWeb => {
            tr!("Only a finished web page in a Browser tab can reset site data.").into()
        }
        Refusal::NotBrowserPage => {
            tr!("Only a page in a Browser tab can reset site data.").into()
        }
        Refusal::AgentBusy => {
            tr!("Wait for the agent to finish using this page, then reset its site data.").into()
        }
        Refusal::InspectorOpen => {
            tr!("Close the inspector before resetting this page's site data.").into()
        }
        Refusal::SharedProfile | Refusal::NotExclusive => tr!(
            "This page's Browser profile is shared. Use a temporary tab or a profile with only this tab open."
        )
        .into(),
        Refusal::NotClearable => tr!("This kind of site data can't be reset here.").into(),
        Refusal::Changed => {
            tr!("The Browser page or profile changed. Try the reset again.").into()
        }
        Refusal::Busy => tr!(
            "A site-data reset for this Browser tab is already waiting for confirmation or running."
        )
        .into(),
    }
}

/// The pane's sentence after the fixed command. Only `Reset` claims success.
#[cfg(target_os = "macos")]
fn site_data_outcome(
    outcome: crate::web_panels::site_data::Outcome,
    origin: &str,
    profile: &str,
) -> String {
    use crate::web_panels::site_data::Outcome;
    match outcome {
        Outcome::Reset => threadbear_core::trf!(
            "Reset site data for {origin} in \"{profile}\". Reload the page to see it. Cookies, passwords and the HTTP cache were not changed.",
            origin = origin,
            profile = profile
        ),
        Outcome::Refused(refusal) => site_data_refusal(refusal),
        Outcome::Unconfirmed => threadbear_core::trf!(
            "The reset for {origin} was sent but couldn't be confirmed. Reload the page to check; don't assume it was cleared.",
            origin = origin
        ),
    }
}

/// Why the human inspector is closed or disabled, in words the pane shows.
fn inspector_refusal(reason: crate::web_panels::browser_inspector::Refusal) -> String {
    use crate::web_panels::browser_inspector::Refusal;
    match reason {
        Refusal::RuntimeUnavailable => tr!("The web runtime isn't available.").into(),
        Refusal::NoSuchTab => tr!("Choose a Browser tab first.").into(),
        Refusal::NotSelected => tr!("This Browser tab isn't the one on show.").into(),
        Refusal::Closed => tr!("This Browser tab is closed.").into(),
        Refusal::NotReady => tr!("Wait for this Browser page to open before inspecting it.").into(),
        Refusal::NotWeb => tr!("Only a web page in a Browser tab can be inspected.").into(),
        Refusal::NotBrowserPage => tr!("Only a page in a Browser tab can be inspected.").into(),
        Refusal::AgentChanging => {
            tr!("Wait for the agent to finish using this page, then inspect it.").into()
        }
    }
}

/// A page's host, for History rows whose title hasn't arrived yet.
fn browser_host(url: &str) -> String {
    let host = url
        .split_once("://")
        .map(|(_, rest)| rest.split(['/', '?', '#']).next().unwrap_or_default())
        .unwrap_or_default();
    if host.is_empty() {
        url.to_owned()
    } else {
        host.to_owned()
    }
}

// ---------------------------------------------------------------- the rail

impl crate::app::Threadbear {
    /// The rail's Browser button: the count of the thread's pages, and the
    /// accent dot while one's handed to Mike. None without BrowserBear.
    pub(crate) fn browser_rail(&self, thread: &str, cx: &App) -> Option<(usize, bool)> {
        let Some(model) = model(cx) else {
            return Some((0, false));
        };
        let b = model.read(cx);
        let tabs = b.tabs_for(thread);
        Some((tabs.len(), tabs.iter().any(AgentTab::yours)))
    }

    /// The agent handing a page over is the one time the pane opens by itself,
    /// and coming back to a thread with a page still Mike's turn opens it
    /// again: the runner's one-shot show_panel can be cleared by a message,
    /// and the waiting tab is what counts (`PanelRail`'s onChange and onAppear).
    pub(crate) fn browser_changed(&mut self, cx: &mut Context<Self>) {
        // A project's page isn't a thread: coming back from it counts as
        // coming back to the thread, as Swift's rail appearing again does.
        if self.projects.open.is_some() {
            self.browser_handoff_seen = None;
            return;
        }
        let Some(thread) = self.pane_thread() else {
            return;
        };
        let Some(model) = model(cx) else { return };
        let key = bear::handoff_key(&model.read(cx).tabs, &thread.id);
        if key == self.browser_handoff_seen {
            return;
        }
        self.browser_handoff_seen = key.clone();
        if key.is_some() {
            let (side, id) = (self.side.clone(), thread.id);
            side.update(cx, |side, cx| {
                side.browser_show_agents(&id);
                side.choose_section(&id, BROWSER, cx);
            });
            self.show_pane(BROWSER, cx);
        }
    }
}

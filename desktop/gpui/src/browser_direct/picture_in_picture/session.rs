// The live session around one controller and one image-only window.
//
// T3 Code's `openPictureInPicture` starts a frame capture for exactly one
// tab, shows an image window inactive, and releases both when the window
// closes or the tab goes. This file is the equivalent for the CEF still
// source: one registry entry per owner, one window, one controller. It never
// selects a Browser tab, focuses the page, changes hidden/mute state or sends
// input. Closing the window ends capture; closing/stopping the session closes
// the window.
//
// The same `capture_once` is used by the person's window and by the
// automation-only bounded sample, so there is no second capture stack.
//
// Copyright (c) 2026 T3 Tools Inc. (MIT; docs/third-party/t3-code-MIT.txt).

use super::cef;
use super::window;
use super::{
    now_ms, Controller, Frame, FrameDecision, Owner, Policy, StartRefusal, Status, StopReason, Tick,
};
use gpui_kit::{AnyWindowHandle, App, AsyncApp, Entity};
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::rc::Rc;
use std::time::Duration;
use threadbear_web::PanelPage;

use super::super::environment::CaptureLease;
use super::super::TabControl;

const MAX_ENDED_RECORDS: usize = 8;

thread_local! {
    // One entry per exact thread/tab on the main thread. A stale entry's
    // `Drop` sets its stop flag, and the loop closes its own window.
    static RUNNING: RefCell<HashMap<Owner, Running>> = RefCell::new(HashMap::new());
    // The last ended status for a tab, kept only until the fixture (or the
    // next open/close) reads it. Bounded, so a closed tab cannot leave an
    // unbounded registry behind.
    static ENDED: RefCell<Vec<(Owner, Status)>> = const { RefCell::new(Vec::new()) };
}

pub(super) struct Running {
    pub(super) handle: AnyWindowHandle,
    controller: Rc<RefCell<Controller>>,
    stop: Rc<Cell<bool>>,
}

impl Running {
    pub(super) fn status(&self) -> Status {
        self.controller.borrow().status()
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        self.stop.set(true);
    }
}

/// Hold the existing per-tab command slot only while a still is being taken.
/// Without it a direct command could start its own capture in the same
/// interval; the page itself is untouched, and no input is blocked.
struct CaptureGuard(Rc<TabControl>);

impl CaptureGuard {
    fn take(control: &Rc<TabControl>) -> Option<Self> {
        if control.busy.replace(true) {
            None
        } else {
            Some(Self(control.clone()))
        }
    }
}

impl Drop for CaptureGuard {
    fn drop(&mut self) {
        self.0.busy.set(false);
    }
}

/// The actual bounded still from the automation-only sample. It is not a
/// window and it is not a file: just what was captured and validated.
pub(crate) struct Sample {
    pub(crate) width: u32,
    pub(crate) height: u32,
    pub(crate) bytes: usize,
    pub(crate) quality: u8,
}

enum CaptureFailure {
    Retry,
    Stop(StopReason),
}

/// One still through the existing CEF path. The person's window and the
/// automation sample both call this; the window adds only the GPUI surface.
async fn capture_once(
    owner: &Owner,
    page: &PanelPage,
    control: &Rc<TabControl>,
    policy: &Policy,
    cx: &AsyncApp,
) -> Result<Frame, CaptureFailure> {
    let Some(_guard) = CaptureGuard::take(control) else {
        return Err(CaptureFailure::Retry);
    };
    let Some(before) = cef::screenshot_gate(page, control, cx).await else {
        return Err(CaptureFailure::Stop(StopReason::DocumentClosed));
    };
    let layout = page.environment_layout();
    let Ok(lease) = CaptureLease::begin_at(page.environment(), layout) else {
        return Err(CaptureFailure::Retry);
    };
    let Some(captured) = cef::capture_jpeg(page, policy, cx).await else {
        return Err(CaptureFailure::Retry);
    };
    if cef::screenshot_gate(page, control, cx).await.as_ref() != Some(&before) {
        return Err(CaptureFailure::Stop(StopReason::DocumentClosed));
    }
    if !lease
        .finish_at(page.environment_layout())
        .is_ok_and(|capture| capture.valid)
    {
        return Err(CaptureFailure::Retry);
    }
    let observed = cef::observe(owner, page, control);
    Ok(Frame {
        jpeg: captured.jpeg,
        width: captured.width,
        height: captured.height,
        quality: captured.quality,
        observed,
    })
}

/// One actual bounded sample of the exact selected page, with no window and
/// no focus. The signed fixture uses this while the app is kept behind; the
/// native floating window is a separate check.
pub(crate) async fn sample(
    thread: &str,
    tab: &str,
    page: &PanelPage,
    control: &Rc<TabControl>,
    cx: &AsyncApp,
) -> Result<Sample, StartRefusal> {
    let owner = Owner {
        thread: thread.to_owned(),
        tab: tab.to_owned(),
    };
    let observation = cef::observe(&owner, page, control);
    let policy = Policy::default();
    let mut controller = Controller::begin(&observation, 0, policy.clone(), 0)?;
    match capture_once(&owner, page, control, &policy, cx).await {
        Ok(frame) => match controller.on_frame(&frame, 0) {
            FrameDecision::Deliver { .. } | FrameDecision::Unchanged { .. } => Ok(Sample {
                width: frame.width,
                height: frame.height,
                bytes: frame.jpeg.len(),
                quality: frame.quality,
            }),
            FrameDecision::Rejected(_) | FrameDecision::Stop(_) => Err(StartRefusal::Unavailable),
        },
        Err(CaptureFailure::Stop(_)) => Err(StartRefusal::DocumentUnavailable),
        Err(CaptureFailure::Retry) => Err(StartRefusal::Unavailable),
    }
}

/// Open the one image window for this tab, or return the already open one
/// without selecting or focusing anything.
pub(crate) fn open(
    thread: &str,
    tab: &str,
    title: String,
    page: Rc<PanelPage>,
    control: Rc<TabControl>,
    cx: &mut App,
) -> Result<Status, StartRefusal> {
    let owner = Owner {
        thread: thread.to_owned(),
        tab: tab.to_owned(),
    };
    let observation = cef::observe(&owner, page.as_ref(), control.as_ref());
    let existing = RUNNING.with(|sessions| {
        sessions
            .borrow()
            .get(&owner)
            .map(|running| (running.handle, running.status(), running.controller.clone()))
    });
    let still_open = existing.filter(|(handle, status, controller)| {
        status.ended.is_none()
            && window::is_open(*handle, cx)
            && controller.borrow().is_current(&observation)
    });
    if let Some((_, status, _)) = still_open {
        return Ok(status);
    }
    // A closed or ended window's entry is stale: stop it and close its
    // window before another opens.
    let stale = RUNNING.with(|sessions| sessions.borrow_mut().remove(&owner));
    if let Some(stale) = stale {
        stale.stop.set(true);
        window::close(stale.handle, cx);
    }
    forget_ended(&owner);
    let running = start(owner.clone(), title, page, control, cx)?;
    let status = running.status();
    RUNNING.with(|sessions| {
        sessions.borrow_mut().insert(owner, running);
    });
    Ok(status)
}

/// Stop capture and close this tab's window. Returns whether a session was
/// present; a stale session still ends through `Drop`.
pub(crate) fn close(thread: &str, tab: &str, cx: &mut App) -> bool {
    let owner = Owner {
        thread: thread.to_owned(),
        tab: tab.to_owned(),
    };
    let running = RUNNING.with(|sessions| sessions.borrow_mut().remove(&owner));
    if let Some(running) = running {
        running.stop.set(true);
        let handle = running.handle;
        // The tab/conversation close is already inside an app update; close
        // the floating window once that update is over.
        cx.defer(move |cx| {
            window::close(handle, cx);
        });
        true
    } else {
        forget_ended(&owner);
        false
    }
}

pub(crate) fn status(thread: &str, tab: &str) -> Option<Status> {
    let owner = Owner {
        thread: thread.to_owned(),
        tab: tab.to_owned(),
    };
    if let Some(status) =
        RUNNING.with(|sessions| sessions.borrow().get(&owner).map(Running::status))
    {
        return Some(status);
    }
    ENDED.with(|ended| {
        let mut ended = ended.borrow_mut();
        let index = ended.iter().position(|(saved, _)| saved == &owner)?;
        Some(ended.remove(index).1)
    })
}

fn forget_ended(owner: &Owner) {
    ENDED.with(|ended| {
        ended.borrow_mut().retain(|(saved, _)| saved != owner);
    });
}

fn remember_ended(owner: Owner, status: Status) {
    if status.ended.is_none() {
        return;
    }
    ENDED.with(|ended| {
        let mut ended = ended.borrow_mut();
        ended.retain(|(saved, _)| saved != &owner);
        ended.push((owner, status));
        if ended.len() > MAX_ENDED_RECORDS {
            ended.remove(0);
        }
    });
}

fn start(
    owner: Owner,
    title: String,
    page: Rc<PanelPage>,
    control: Rc<TabControl>,
    cx: &mut App,
) -> Result<Running, StartRefusal> {
    let observation = cef::observe(&owner, page.as_ref(), control.as_ref());
    let controller = Rc::new(RefCell::new(Controller::begin(
        &observation,
        0,
        Policy::default(),
        now_ms(),
    )?));
    let title = if title.trim().is_empty() {
        threadbear_core::tr!("Browser preview").to_owned()
    } else {
        threadbear_core::trf!("Picture in picture · {title}", title = title)
    };
    let (handle, view): (AnyWindowHandle, Entity<window::PictureInPictureView>) =
        window::open(title, None, cx).map_err(|_| StartRefusal::WindowOpen)?;
    controller
        .borrow_mut()
        .set_window_id(handle.window_id().as_u64());
    let stop = Rc::new(Cell::new(false));
    let loop_stop = stop.clone();
    let loop_controller = controller.clone();
    cx.spawn(async move |cx| {
        loop {
            if loop_stop.get() {
                break;
            }
            let observation = cef::observe(&owner, page.as_ref(), control.as_ref());
            let open = window::is_open(handle, cx);
            let visible = open && window::is_visible(handle, cx);
            let tick = loop_controller
                .borrow_mut()
                .tick(&observation, open, now_ms());
            if !visible
                && loop_controller.borrow().delivered() > 0
                && !matches!(tick, Tick::Stop(_))
            {
                cx.background_executor()
                    .timer(Duration::from_millis(100))
                    .await;
                continue;
            }
            match tick {
                Tick::Wait => {
                    cx.background_executor()
                        .timer(Duration::from_millis(50))
                        .await;
                }
                Tick::Stop(reason) => {
                    loop_controller.borrow_mut().stop(reason, now_ms());
                    break;
                }
                Tick::Capture => {
                    let policy = loop_controller.borrow().policy().clone();
                    match capture_once(&owner, page.as_ref(), &control, &policy, cx).await {
                        Ok(frame) => {
                            if loop_stop.get() {
                                break;
                            }
                            if !window::is_open(handle, cx) {
                                loop_controller
                                    .borrow_mut()
                                    .stop(StopReason::WindowClosed, now_ms());
                                break;
                            }
                            let decision = loop_controller.borrow_mut().on_frame(&frame, now_ms());
                            match decision {
                                FrameDecision::Deliver { .. } => {
                                    if !window::is_open(handle, cx) {
                                        loop_controller
                                            .borrow_mut()
                                            .stop(StopReason::WindowClosed, now_ms());
                                        break;
                                    }
                                    window::show_frame(handle, &view, &frame, cx);
                                }
                                FrameDecision::Unchanged { .. } | FrameDecision::Rejected(_) => {}
                                FrameDecision::Stop(reason) => {
                                    loop_controller.borrow_mut().stop(reason, now_ms());
                                    break;
                                }
                            }
                        }
                        Err(CaptureFailure::Stop(reason)) => {
                            loop_controller.borrow_mut().stop(reason, now_ms());
                            break;
                        }
                        Err(CaptureFailure::Retry) => {
                            if loop_controller
                                .borrow_mut()
                                .on_capture_error(now_ms())
                                .is_some()
                            {
                                break;
                            }
                            continue;
                        }
                    }
                }
            }
        }
        let ended = loop_controller.borrow().ended().is_none();
        if ended {
            loop_controller
                .borrow_mut()
                .stop(StopReason::ClosedByOwner, now_ms());
        }
        let status = loop_controller.borrow().status();
        let superseded = RUNNING.with(|sessions| {
            sessions
                .borrow()
                .get(&owner)
                .is_some_and(|running| !Rc::ptr_eq(&running.controller, &loop_controller))
        });
        if !superseded {
            remember_ended(owner.clone(), status);
            RUNNING.with(|sessions| {
                let mut sessions = sessions.borrow_mut();
                let ours = sessions
                    .get(&owner)
                    .is_some_and(|running| Rc::ptr_eq(&running.controller, &loop_controller));
                if ours {
                    sessions.remove(&owner);
                }
            });
        }
        window::close(handle, cx);
    })
    .detach();
    Ok(Running {
        handle,
        controller,
        stop,
    })
}

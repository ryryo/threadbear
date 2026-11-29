//! The concrete CEF transport for the accepted direct-input planner.
//!
//! This module deliberately exposes only three narrow page actions: a click,
//! a hover, and a wheel step. They plan through `super::direct_input` and send
//! through the exact `BrowserHost` of one `PanelPage`. Nothing here moves the
//! desktop pointer, activates or focuses a control on its own, reads the
//! clipboard, runs page JavaScript, starts media, or stages a file. The
//! identity is the main frame plus the page's document counters, not CEF's
//! current focus: hidden tabs remain usable, and a press may legitimately
//! move focus.
//!
//! # Caller contract
//!
//! The parent keeps its existing `browser_direct` lifecycle. This module adds
//! no registry and no second cancellation path.
//!
//! 1. Run the existing same-page gates first: `wait_for_mutation`, `blocked`,
//!    `uncertain`, and the `busy` claim. A native action is a mutation.
//! 2. Call `page.begin_direct_action()` immediately before the first event.
//!    That records the current AppKit input count so a dialog or popup opened
//!    by this action is not mistaken for a person taking control.
//! 3. Construct `CefInput::new(page, control.generation.get())` after those
//!    gates. It captures the main frame's CEF identifier, `page.loads()`, the
//!    address and the AppKit input count. Every event checks them again before
//!    sending; a changed page returns an error before the event.
//! 4. Call `click`, `hover` or `wheel` while the existing `Busy` guard is
//!    alive. There is no `end_direct_action`: the existing `Busy::drop` clears
//!    `busy`, `mutation` and `block_browser_input`. Do not call
//!    `page.note_input()` for this path; that is the DevTools/scripted-input
//!    stand-in, not a person's AppKit click.
//! 5. On cancellation, a caller holding an `InputState` (drag or keyboard)
//!    calls `state.release_all(&input)` for the same document; on handoff,
//!    navigation or a replaced document it calls `state.document_lost(&input)`
//!    and keeps the existing `control.invalidate()` /
//!    `control.world.set(None)` calls. The narrow click/hover/wheel methods
//!    own and clean up their temporary state.
//! 6. `Handoff` keeps its existing order: `control.set_human(true)`,
//!    `page.dismiss_dialog()`, then wait for `control.mutating()` to become
//!    false. `Navigate` and `History` keep calling
//!    `page.begin_direct_action()` before changing the page.
//!
//! Drag, keyboard input and held-state cleanup are deliberately not wrapped
//! here. A caller that needs them must use `super::direct_input` directly with
//! the same `Gate` and this `CefInput`; that keeps those higher-risk paths
//! behind the existing same-page and ownership gates. A text or IME action
//! that windowed CEF cannot represent is not given a synthetic fallback:
//! `ime_commit_text` and the other `ime_*` methods are documented for
//! windowless rendering only, and this Browser is a native child view.

use super::direct_input::{
    self, Click, Gate, Hover, InputState, Receipt, Transport, Viewport, Wheel,
};
use super::PanelPage;
use cef::{
    BrowserHost, CefString, Frame, ImplBrowser, ImplBrowserHost, ImplFrame, KeyEvent, MouseEvent,
};

/// One page's concrete CEF transport. `frame` is the main frame captured when
/// the caller resolved the action, not a UI focus claim. Every method must run
/// on CEF's UI thread, which is the app's main thread; the borrowed page keeps
/// this value off other threads.
pub struct CefInput<'a> {
    page: &'a PanelPage,
    host: BrowserHost,
    frame: Frame,
    frame_id: String,
    loads: u32,
    address: String,
    input_count: u64,
    generation: u64,
    viewport: Viewport,
    canvas: (f64, f64),
}

impl<'a> CefInput<'a> {
    /// Bind to one page's current main frame and layout. The caller supplies
    /// the ownership generation it checked; this value goes into
    /// `direct_input::Input` and is compared by the caller's `Gate` too.
    pub fn new(page: &'a PanelPage, generation: u64) -> Result<Self, String> {
        let host = page
            .browser
            .host()
            .ok_or_else(|| "the Browser page has no native host".to_owned())?;
        let frame = page
            .browser
            .main_frame()
            .ok_or_else(|| "the Browser page has no main frame".to_owned())?;
        let frame_id = frame_identity(&frame)?;
        let (_, _, width, height) = page.bounds();
        // A background tab can have no current layout slot but still has a
        // real CEF view from its last placement. Fall back to the picture's
        // point size, never to a guessed or backing-pixel size.
        let (width, height) = if width >= 1.0 && height >= 1.0 {
            (f64::from(width), f64::from(height))
        } else {
            page.picture_size()
                .filter(|(width, height)| *width >= 1.0 && *height >= 1.0)
                .unwrap_or((f64::from(width), f64::from(height)))
        };
        let viewport = Viewport::new(width, height)
            .map_err(|reason| format!("the Browser view has no native input area: {reason}"))?;
        Ok(Self {
            page,
            host,
            frame,
            frame_id,
            loads: page.loads(),
            address: page.address(),
            input_count: page.input_count(),
            generation,
            viewport,
            canvas: (width, height),
        })
    }

    /// The exact page space this binding uses. A caller that plans drag or
    /// keyboard input through `super::direct_input` directly should pass this
    /// to `direct_input::Input`, rather than guessing a size.
    pub fn viewport(&self) -> Viewport {
        self.viewport
    }

    /// The native view's point size used for the pointer plan. This is the
    /// same canvas `viewport()` came from, not a backing-pixel size.
    pub fn canvas(&self) -> (f64, f64) {
        self.canvas
    }

    /// CEF's current logarithmic zoom level for this page. The caller converts
    /// it to a factor (`1.2^level`) and must refuse coordinates when that does
    /// not match the app's laid-out zoom.
    pub fn zoom_level(&self) -> f64 {
        self.host.zoom_level()
    }

    /// Re-run the same-page check without sending anything. This is for a
    /// caller that plans a higher-risk action and wants to report a changed
    /// page before it starts; the narrow click/hover/wheel methods already do
    /// this on every event.
    pub fn ensure_current(&self) -> Result<(), String> {
        self.current()
    }

    /// A narrow left/right/middle click. The planner's own press/release and
    /// modifier bookkeeping is reused; a failed press is cleaned up before the
    /// receipt returns.
    pub fn click<G: Gate + ?Sized>(&self, gate: &G, spec: Click) -> Receipt {
        let mut state = InputState::default();
        let input = direct_input::Input::new(self, gate, self.generation, self.viewport);
        let receipt = direct_input::click(&mut state, &input, spec);
        self.cleanup(&mut state);
        receipt
    }

    /// A hover is a page pointer move only. It does not move the OS cursor and
    /// does not focus or activate anything.
    pub fn hover<G: Gate + ?Sized>(&self, gate: &G, spec: Hover) -> Receipt {
        let state = InputState::default();
        let input = direct_input::Input::new(self, gate, self.generation, self.viewport);
        direct_input::hover(&state, &input, spec)
    }

    /// A wheel step in page pixels at a page point.
    pub fn wheel<G: Gate + ?Sized>(&self, gate: &G, spec: Wheel) -> Receipt {
        let state = InputState::default();
        let input = direct_input::Input::new(self, gate, self.generation, self.viewport);
        direct_input::wheel(&state, &input, spec)
    }

    fn cleanup(&self, state: &mut InputState) {
        if !state.held() {
            return;
        }
        if self.current().is_ok() {
            let _ = state.release_all(self);
        }
        if state.held() {
            let _ = state.document_lost(self);
        }
    }

    /// The same-page check made before every event. It reuses the page's
    /// existing load, address and AppKit input counters, so this is not a
    /// second document or ownership registry.
    fn current(&self) -> Result<(), String> {
        if self.page.loads() != self.loads {
            return Err("the page document changed before native input".to_owned());
        }
        if self.page.address() != self.address {
            return Err("the page address changed before native input".to_owned());
        }
        if self.page.input_count() != self.input_count {
            return Err("a person used the page before native input".to_owned());
        }
        if self.frame.is_valid() != 1 {
            return Err("the page's main frame is no longer valid".to_owned());
        }
        if frame_identity(&self.frame)? != self.frame_id {
            return Err("the page's main frame changed before native input".to_owned());
        }
        let current = self
            .page
            .browser
            .main_frame()
            .ok_or_else(|| "the page's main frame is no longer present".to_owned())?;
        if frame_identity(&current)? != self.frame_id {
            return Err("the page's main frame changed before native input".to_owned());
        }
        Ok(())
    }
}

fn frame_identity(frame: &Frame) -> Result<String, String> {
    if frame.is_valid() != 1 {
        return Err("the page's main frame is no longer valid".to_owned());
    }
    let identifier = frame.identifier();
    let identifier = CefString::from(&identifier).to_string();
    if identifier.is_empty() {
        return Err("the page's main frame has no identity".to_owned());
    }
    Ok(identifier)
}

impl Transport for CefInput<'_> {
    fn mouse_move(&self, event: &MouseEvent, leave: bool) -> Result<(), String> {
        self.current()?;
        self.host
            .send_mouse_move_event(Some(event), if leave { 1 } else { 0 });
        Ok(())
    }

    fn mouse_click(
        &self,
        event: &MouseEvent,
        button: cef::MouseButtonType,
        up: bool,
        count: i32,
    ) -> Result<(), String> {
        self.current()?;
        self.host
            .send_mouse_click_event(Some(event), button, if up { 1 } else { 0 }, count);
        Ok(())
    }

    fn mouse_wheel(&self, event: &MouseEvent, delta_x: i32, delta_y: i32) -> Result<(), String> {
        self.current()?;
        self.host
            .send_mouse_wheel_event(Some(event), delta_x, delta_y);
        Ok(())
    }

    fn key(&self, event: &KeyEvent) -> Result<(), String> {
        self.current()?;
        self.host.send_key_event(Some(event));
        Ok(())
    }

    fn edit(&self, command: &str) -> Result<(), String> {
        if !matches!(
            command,
            direct_input::EDIT_SELECT_ALL | direct_input::EDIT_UNDO | direct_input::EDIT_REDO
        ) {
            return Err("that native edit command is outside direct input".to_owned());
        }
        self.current()?;
        let frame = self
            .page
            .browser
            .focused_frame()
            .or_else(|| self.page.browser.main_frame())
            .ok_or_else(|| "the page has no frame for a native edit command".to_owned())?;
        if frame.is_valid() != 1 {
            return Err("the page's edit frame is no longer valid".to_owned());
        }
        self.page.edit(command);
        Ok(())
    }

    fn capture_lost(&self) -> Result<(), String> {
        // This is the reset path for a document that has just gone away, so it
        // must still run when `current()` would fail.
        self.host.send_capture_lost_event();
        Ok(())
    }
}

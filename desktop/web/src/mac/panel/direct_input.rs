//! Native CEF input for one embedded Browser page.
//!
//! The parent resolves a document, a reference and its actionability; this
//! module turns that bound point, or a browser-only key/text request, into
//! `cef::BrowserHost` input. A point here is CSS/DIP from the top-left of the
//! Browser view, the space `cef::MouseEvent` x/y uses. It is not a backing
//! pixel: never multiply by `devicePixelRatio` or a PNG scale. A screenshot
//! point is divided by that scale first; a point inside a child frame has its
//! frame origin added by the parent. Wheel deltas are DIP pixels too, not OS
//! wheel lines or a scrollbar's UI position.
//!
//! Native path on a windowed Mac Browser:
//!
//! - `BrowserHost::send_mouse_move_event` and `send_mouse_click_event` take a
//!   view-relative point, a CEF button and a click count. They move the page's
//!   pointer, never the OS cursor. A pressed button is kept in `InputState`
//!   and released by `release_all`/`document_lost`.
//! - `BrowserHost::send_mouse_wheel_event` takes a view-relative point and
//!   integer pixel deltas. The precision flag says the deltas are pixels.
//! - `BrowserHost::send_key_event` is the windowed key path. Raw key down and
//!   key up carry the VKEY and Mac native key code; a `KEYEVENT_CHAR` carries
//!   one UTF-16 code unit. `focus_on_editable_field` is set so the browser does
//!   not turn a page key into its own shortcut.
//!
//! CEF's IME methods (`ime_set_composition`, `ime_commit_text`,
//! `ime_finish_composing_text`, `ime_cancel_composition`) and its drag-target
//! methods are documented as windowless-rendering only. This Browser is a
//! native child view, so this module does not call them: they cannot be relied
//! on to retain a composition or a drag destination here. Text therefore goes
//! through trusted `KEYEVENT_CHAR` events. That inserts text for a focused
//! editor, but it is not an IME composition: it cannot show composing text,
//! underlines, or a multi-character commit. Real IME input needs AppKit and the
//! OS keyboard, which this work package deliberately does not touch. A
//! candidate native test for the limitation is a fixture that records
//! `compositionstart`/`compositionend` and compares this path with a real IME;
//! the expected result is no composition events from this path.
//!
//! Reused, at the plan's revisions:
//!
//! - T3 Code `c2fcbd79523e0731a6d0ed354c3ec1e36713bb88`,
//!   `apps/server/src/preview/ServerBrowserPage.ts`: `targetPoint` (a bound
//!   point is the centre of the target), `click`/`clickTarget` (button,
//!   click count), `hover`, `typeKeys` (keys for ordinary text, text insertion
//!   for line breaks, a delivered-character count on a deadline), `press`
//!   (modifiers plus key), `drag` (source and target, five moves), and
//!   `focusTextTarget` (an editable, enabled field must own focus). T3 uses
//!   Playwright; this module applies those decisions to CEF's native calls.
//! - Orca `1d0435cbba5ac4665fe71b2db2e3486fb2920005`,
//!   `src/main/browser/cdp/input/guest-direct-key-input.ts` and
//!   `guest-key-event-plan.ts`: key runs, Enter's character event, modifier
//!   state, and native edit commands (`selectAll`, `undo`, `redo`) instead of
//!   OS keyboard events.
//! - Orca `cdp-pointer-targets.ts` and `cdp-pointer-input.ts`: finite pointer
//!   values, button masks, held-button state, and the click-count rule for
//!   double/triple clicks.
//! - Orca's CLI allowlists in `src/cli/specs/browser-basic.ts` and
//!   `browser-advanced.ts`: click, hover, focus, keypress, drag, inserttext,
//!   mouse move/down/up/wheel names. This module accepts only those page
//!   inputs and rejects OS/media/browser keys.
//!
//! Not reused: Electron `webContents` input, a raw DevTools protocol, OS or
//! AppKit pointer/key injection, main-world globals, synthetic DOM events,
//! file drops without a W06/FIL-01 grant, and the clipboard (INP-10). Command
//! or Control C/X/V (and Shift/Command/Control+Insert) are refused rather
//! than letting a native key path read or overwrite the OS clipboard.
//!
//! The parent owns module registration, the exact `BrowserHost`/`Frame`
//! binding, document/ref resolution and per-tab mutation/ownership. This file
//! only owns the CEF input plan and its receipts.
//!
//! Portions adapted from Orca (Copyright (c) 2026 Lovecast Inc.) and T3 Code
//! (Copyright (c) 2026 T3 Tools Inc.), both MIT. Their notices are beside the
//! existing direct-input helper at `desktop/gpui/src/browser_direct/`.

use cef::{KeyEvent, KeyEventType, MouseButtonType, MouseEvent};

/// Shift, from CEF's event flags (the same bits `MouseEvent`/`KeyEvent` take).
pub const MODIFIER_SHIFT: u32 = cef::sys::cef_event_flags_t::EVENTFLAG_SHIFT_DOWN.0;
pub const MODIFIER_CONTROL: u32 = cef::sys::cef_event_flags_t::EVENTFLAG_CONTROL_DOWN.0;
pub const MODIFIER_ALT: u32 = cef::sys::cef_event_flags_t::EVENTFLAG_ALT_DOWN.0;
pub const MODIFIER_META: u32 = cef::sys::cef_event_flags_t::EVENTFLAG_COMMAND_DOWN.0;

const BUTTON_LEFT: u32 = cef::sys::cef_event_flags_t::EVENTFLAG_LEFT_MOUSE_BUTTON.0;
const BUTTON_MIDDLE: u32 = cef::sys::cef_event_flags_t::EVENTFLAG_MIDDLE_MOUSE_BUTTON.0;
const BUTTON_RIGHT: u32 = cef::sys::cef_event_flags_t::EVENTFLAG_RIGHT_MOUSE_BUTTON.0;
const WHEEL_PRECISION: u32 = cef::sys::cef_event_flags_t::EVENTFLAG_PRECISION_SCROLLING_DELTA.0;

/// Commands understood by `PanelPage::edit` and `cef::Frame`.
pub const EDIT_SELECT_ALL: &str = "selectAll";
pub const EDIT_UNDO: &str = "undo";
pub const EDIT_REDO: &str = "redo";

/// One page's native CEF calls. The app adapts its exact `BrowserHost` and
/// focused `Frame`; tests use a recorder. Every call is page-scoped: it never
/// borrows AppKit focus, moves the OS pointer, or reads the clipboard.
pub trait Transport {
    fn mouse_move(&self, event: &MouseEvent, leave: bool) -> Result<(), String>;
    fn mouse_click(
        &self,
        event: &MouseEvent,
        button: MouseButtonType,
        up: bool,
        count: i32,
    ) -> Result<(), String>;
    fn mouse_wheel(&self, event: &MouseEvent, delta_x: i32, delta_y: i32) -> Result<(), String>;
    fn key(&self, event: &KeyEvent) -> Result<(), String>;
    fn edit(&self, command: &str) -> Result<(), String>;
    fn capture_lost(&self) -> Result<(), String>;
}

/// A parent-owned check made before each step. `generation` is the parent's
/// document/ownership generation (the same one its per-tab mutation queue
/// invalidates); `cancelled` and `expired` are its command deadline.
pub trait Gate {
    fn generation(&self) -> u64;
    fn cancelled(&self) -> bool;
    fn expired(&self) -> bool;
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Stop {
    Cancelled,
    Expired,
    Changed,
}

impl Stop {
    fn reason(self) -> &'static str {
        match self {
            Self::Cancelled => "the command was cancelled before it finished",
            Self::Expired => "the command deadline passed before it finished",
            Self::Changed => "the page changed before the input finished",
        }
    }
}

/// CSS/DIP size of the Browser view. The parent supplies its current laid-out
/// size; a point outside it is rejected rather than clipped onto another view.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Viewport {
    width: f64,
    height: f64,
}

impl Viewport {
    pub fn new(width: f64, height: f64) -> Result<Self, String> {
        if !width.is_finite() || !height.is_finite() || width < 1.0 || height < 1.0 {
            return Err("the Browser view has no finite layout size".to_owned());
        }
        if width > f64::from(i32::MAX) || height > f64::from(i32::MAX) {
            return Err("the Browser view is larger than native input can address".to_owned());
        }
        Ok(Self { width, height })
    }
}

/// A view-relative CSS/DIP point. `from_backing` is for a coordinate read from
/// a screenshot: it divides by the screenshot's scale before the point reaches
/// CEF. A DOM point is already CSS; a child frame's origin is the parent's job.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct CssPoint {
    pub x: f64,
    pub y: f64,
}

impl CssPoint {
    pub fn new(x: f64, y: f64) -> Result<Self, String> {
        if !x.is_finite() || !y.is_finite() {
            return Err("a Browser pointer point must be finite".to_owned());
        }
        Ok(Self { x, y })
    }

    pub fn from_backing(x: f64, y: f64, scale: f64) -> Result<Self, String> {
        if !scale.is_finite() || scale <= 0.0 {
            return Err("a screenshot scale must be finite and greater than zero".to_owned());
        }
        Self::new(x / scale, y / scale)
    }
}

/// A CEF input result plus what was delivered before a stop. `Partial` and
/// `OutcomeUnknown` both map to the parent's `outcome_unknown`: the page may
/// have observed part of the command. `NotExecuted` maps to `not_executed`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReceiptStatus {
    Done,
    NotExecuted,
    Partial,
    OutcomeUnknown,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Receipt {
    pub status: ReceiptStatus,
    pub reason: Option<String>,
    /// Characters/steps delivered before a partial stop; zero otherwise.
    pub delivered: usize,
    pub total: usize,
}

impl Receipt {
    fn done(delivered: usize, total: usize) -> Self {
        Self {
            status: ReceiptStatus::Done,
            reason: None,
            delivered,
            total,
        }
    }

    fn not_executed(reason: impl Into<String>) -> Self {
        Self {
            status: ReceiptStatus::NotExecuted,
            reason: Some(reason.into()),
            delivered: 0,
            total: 0,
        }
    }

    fn partial(reason: impl Into<String>, delivered: usize, total: usize) -> Self {
        Self {
            status: ReceiptStatus::Partial,
            reason: Some(reason.into()),
            delivered,
            total,
        }
    }

    fn unknown(reason: impl Into<String>) -> Self {
        Self {
            status: ReceiptStatus::OutcomeUnknown,
            reason: Some(reason.into()),
            delivered: 0,
            total: 0,
        }
    }

    pub fn is_done(&self) -> bool {
        self.status == ReceiptStatus::Done
    }
}

/// Per-page held state. It holds only what this module sent; it never reads
/// CEF's own state or another tab's input.
#[derive(Clone, Debug, Default)]
pub struct InputState {
    buttons: u32,
    modifiers: u32,
    keys: Vec<Key>,
    point: Option<(i32, i32)>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ReleaseReport {
    pub buttons: usize,
    pub keys: usize,
    pub capture_lost: bool,
    pub failed: usize,
}

impl InputState {
    pub fn held(&self) -> bool {
        self.buttons != 0 || !self.keys.is_empty()
    }

    /// Release every button and key this module still holds at the last point
    /// it used. Safe to call after a cancel; it does not need a `Gate`.
    pub fn release_all<T: Transport + ?Sized>(&mut self, transport: &T) -> ReleaseReport {
        let mut report = ReleaseReport::default();
        let point = self.point.unwrap_or((0, 0));
        for (button, bit) in buttons() {
            if self.buttons & bit == 0 {
                continue;
            }
            let remaining = self.buttons & !bit;
            let event = MouseEvent {
                x: point.0,
                y: point.1,
                modifiers: self.modifiers | remaining,
            };
            match transport.mouse_click(&event, button, true, 1) {
                Ok(()) => {
                    self.buttons = remaining;
                    report.buttons += 1;
                }
                Err(_) => report.failed += 1,
            }
        }
        for key in self.keys.clone().into_iter().rev() {
            let modifiers = self.modifiers & !key.modifier.unwrap_or(0);
            let event = key_event(&key, KeyEventType::KEYUP, modifiers, None);
            match transport.key(&event) {
                Ok(()) => {
                    self.remove_key(&key);
                    report.keys += 1;
                }
                Err(_) => report.failed += 1,
            }
        }
        report
    }

    /// The navigation/handoff path. The old renderer cannot be addressed by
    /// this `BrowserHost` after a document change, so a mouse-up would land in
    /// the new document. CEF's capture-lost notification is the native reset;
    /// held key-ups are still sent because a lone key-up cannot type.
    pub fn document_lost<T: Transport + ?Sized>(&mut self, transport: &T) -> ReleaseReport {
        let mut report = ReleaseReport {
            capture_lost: transport.capture_lost().is_ok(),
            ..ReleaseReport::default()
        };
        for key in self.keys.clone().into_iter().rev() {
            let event = key_event(&key, KeyEventType::KEYUP, 0, None);
            match transport.key(&event) {
                Ok(()) => {
                    self.remove_key(&key);
                    report.keys += 1;
                }
                Err(_) => report.failed += 1,
            }
        }
        self.buttons = 0;
        report
    }

    fn remember(&mut self, point: (i32, i32)) {
        self.point = Some(point);
    }

    fn press_button(&mut self, button: MouseButtonType) -> bool {
        let bit = button_bit(button);
        if self.buttons & bit != 0 {
            return false;
        }
        self.buttons |= bit;
        true
    }

    fn release_button(&mut self, button: MouseButtonType) {
        self.buttons &= !button_bit(button);
    }

    fn add_key(&mut self, key: Key) {
        if let Some(bit) = key.modifier {
            self.modifiers |= bit;
        }
        if !self.keys.contains(&key) {
            self.keys.push(key);
        }
    }

    fn remove_key(&mut self, key: &Key) {
        if let Some(index) = self.keys.iter().position(|held| held == key) {
            self.keys.remove(index);
        }
        if let Some(bit) = key.modifier {
            if !self.keys.iter().any(|held| held.modifier == Some(bit)) {
                self.modifiers &= !bit;
            }
        }
    }
}

/// One command's page-scoped input. `generation` is the parent's expected
/// document/ownership generation at the moment it resolved the reference.
pub struct Input<'a, T: Transport + ?Sized, G: Gate + ?Sized> {
    transport: &'a T,
    gate: &'a G,
    generation: u64,
    viewport: Viewport,
}

impl<'a, T: Transport + ?Sized, G: Gate + ?Sized> Input<'a, T, G> {
    pub fn new(transport: &'a T, gate: &'a G, generation: u64, viewport: Viewport) -> Self {
        Self {
            transport,
            gate,
            generation,
            viewport,
        }
    }

    fn stopped(&self) -> Option<Stop> {
        // A changed generation means this document/owner is gone. Check it
        // before cancellation so a held input is reset with capture-lost, not
        // released with a mouse-up into whatever document replaced it.
        if self.gate.generation() != self.generation {
            return Some(Stop::Changed);
        }
        if self.gate.cancelled() {
            return Some(Stop::Cancelled);
        }
        if self.gate.expired() {
            return Some(Stop::Expired);
        }
        None
    }

    fn point(&self, point: CssPoint) -> Result<(i32, i32), String> {
        if !point.x.is_finite() || !point.y.is_finite() {
            return Err("a Browser pointer point must be finite".to_owned());
        }
        if point.x < 0.0
            || point.y < 0.0
            || point.x >= self.viewport.width
            || point.y >= self.viewport.height
        {
            return Err("the Browser pointer point is outside the page's layout".to_owned());
        }
        let x = point
            .x
            .round()
            .clamp(0.0, (self.viewport.width - 1.0).max(0.0));
        let y = point
            .y
            .round()
            .clamp(0.0, (self.viewport.height - 1.0).max(0.0));
        Ok((x as i32, y as i32))
    }

    fn mouse(&self, point: CssPoint, modifiers: u32) -> Result<MouseEvent, String> {
        let (x, y) = self.point(point)?;
        Ok(MouseEvent { x, y, modifiers })
    }
}

/// A left/right/middle click with 1 to 3 clicks and explicit modifier bits.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Click {
    pub point: CssPoint,
    pub button: MouseButtonType,
    pub count: u8,
    pub modifiers: u32,
}

impl Click {
    pub fn new(
        point: CssPoint,
        button: MouseButtonType,
        count: u8,
        modifiers: u32,
    ) -> Result<Self, String> {
        if !(1..=3).contains(&count) {
            return Err("a click count must be 1, 2 or 3".to_owned());
        }
        Ok(Self {
            point,
            button,
            count,
            modifiers,
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Hover {
    pub point: CssPoint,
    pub modifiers: u32,
}

/// A wheel step at a page point. Deltas are DIP pixels; the parent never adds
/// a scrollbar's UI position or an OS wheel line here.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Wheel {
    pub point: CssPoint,
    pub delta_x: f64,
    pub delta_y: f64,
    pub modifiers: u32,
}

impl Wheel {
    pub fn new(
        point: CssPoint,
        delta_x: f64,
        delta_y: f64,
        modifiers: u32,
    ) -> Result<Self, String> {
        if !delta_x.is_finite() || !delta_y.is_finite() {
            return Err("a wheel delta must be finite".to_owned());
        }
        if delta_x.abs() > 3000.0 || delta_y.abs() > 3000.0 {
            return Err("a wheel delta is larger than one page gesture".to_owned());
        }
        if delta_x == 0.0 && delta_y == 0.0 {
            return Err("a wheel step needs a non-zero delta".to_owned());
        }
        Ok(Self {
            point,
            delta_x,
            delta_y,
            modifiers,
        })
    }
}

/// A native pointer drag: move to `source`, hold the button, move in equal
/// steps to `target`, release. A drop is delivered, not confirmed; the parent
/// verifies its effect separately. File drops need FIL-01 and are not here.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Drag {
    pub source: CssPoint,
    pub target: CssPoint,
    pub steps: u8,
    pub button: MouseButtonType,
    pub modifiers: u32,
}

impl Drag {
    pub fn new(
        source: CssPoint,
        target: CssPoint,
        steps: u8,
        button: MouseButtonType,
        modifiers: u32,
    ) -> Result<Self, String> {
        if !(1..=20).contains(&steps) {
            return Err("a drag needs 1 to 20 moves".to_owned());
        }
        Ok(Self {
            source,
            target,
            steps,
            button,
            modifiers,
        })
    }
}

/// A browser-only key. Printable ASCII is a character key; everything else is
/// a named key from the page keyboard. No media/browser key is accepted.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Key {
    virtual_key: i32,
    native_key: i32,
    /// The text this key inserts, if any. `None` for Tab, arrows and so on.
    text: Option<char>,
    /// Shift a character needs, or zero.
    modifiers: u32,
    /// Set when this key is itself a modifier, so held state can release it.
    modifier: Option<u32>,
}

impl Key {
    /// Parse a browser-only key name, or one printable ASCII character.
    pub fn parse(name: &str) -> Result<Self, String> {
        if name.is_empty() {
            return Err("a key name is required".to_owned());
        }
        let mut chars = name.chars();
        let first = chars.next().unwrap_or(' ');
        if chars.next().is_none() && first != ' ' {
            return Self::character(first)
                .ok_or_else(|| format!("{name:?} is not a browser key name"));
        }
        let lower = name.to_ascii_lowercase();
        if let Some(key) = named_key(&lower) {
            return Ok(key);
        }
        if let Some(number) = lower.strip_prefix('f') {
            if let Ok(number) = number.parse::<u8>() {
                if let Some((virtual_key, native_key)) = f_key(number) {
                    return Ok(Self {
                        virtual_key,
                        native_key,
                        text: None,
                        modifiers: 0,
                        modifier: None,
                    });
                }
            }
        }
        Err(format!("{name:?} is not a browser key name"))
    }

    /// A printable ASCII character. Non-ASCII text belongs in `type_text`.
    pub fn character(character: char) -> Option<Self> {
        let (native_key, virtual_key, shift) = match character {
            'a'..='z' => (
                letter_native(character)?,
                i32::from(character.to_ascii_uppercase() as u8),
                0,
            ),
            'A'..='Z' => {
                let lower = character.to_ascii_lowercase();
                (
                    letter_native(lower)?,
                    i32::from(lower.to_ascii_uppercase() as u8),
                    MODIFIER_SHIFT,
                )
            }
            '0'..='9' => (digit_native(character)?, i32::from(character as u8), 0),
            ' ' => (49, 0x20, 0),
            '!' => (18, 0x31, MODIFIER_SHIFT),
            '@' => (19, 0x32, MODIFIER_SHIFT),
            '#' => (20, 0x33, MODIFIER_SHIFT),
            '$' => (21, 0x34, MODIFIER_SHIFT),
            '%' => (23, 0x35, MODIFIER_SHIFT),
            '^' => (22, 0x36, MODIFIER_SHIFT),
            '&' => (26, 0x37, MODIFIER_SHIFT),
            '*' => (28, 0x38, MODIFIER_SHIFT),
            '(' => (25, 0x39, MODIFIER_SHIFT),
            ')' => (29, 0x30, MODIFIER_SHIFT),
            '-' => (27, 0xBD, 0),
            '_' => (27, 0xBD, MODIFIER_SHIFT),
            '=' => (24, 0xBB, 0),
            '+' => (24, 0xBB, MODIFIER_SHIFT),
            '[' => (33, 0xDB, 0),
            '{' => (33, 0xDB, MODIFIER_SHIFT),
            ']' => (30, 0xDD, 0),
            '}' => (30, 0xDD, MODIFIER_SHIFT),
            '\\' => (42, 0xDC, 0),
            '|' => (42, 0xDC, MODIFIER_SHIFT),
            ';' => (41, 0xBA, 0),
            ':' => (41, 0xBA, MODIFIER_SHIFT),
            '\'' => (39, 0xDE, 0),
            '"' => (39, 0xDE, MODIFIER_SHIFT),
            ',' => (43, 0xBC, 0),
            '<' => (43, 0xBC, MODIFIER_SHIFT),
            '.' => (47, 0xBE, 0),
            '>' => (47, 0xBE, MODIFIER_SHIFT),
            '/' => (44, 0xBF, 0),
            '?' => (44, 0xBF, MODIFIER_SHIFT),
            '`' => (50, 0xC0, 0),
            '~' => (50, 0xC0, MODIFIER_SHIFT),
            _ => return None,
        };
        Some(Self {
            virtual_key,
            native_key,
            text: Some(character),
            modifiers: shift,
            modifier: None,
        })
    }
}

fn named_key(lower: &str) -> Option<Key> {
    let (virtual_key, native_key, text, modifier) = match lower {
        "enter" | "return" => (0x0D, 36, Some('\r'), None),
        "tab" => (0x09, 48, None, None),
        "backspace" => (0x08, 51, None, None),
        "delete" | "forwarddelete" => (0x2E, 117, None, None),
        "escape" | "esc" => (0x1B, 53, None, None),
        "arrowleft" | "left" => (0x25, 123, None, None),
        "arrowup" | "up" => (0x26, 126, None, None),
        "arrowright" | "right" => (0x27, 124, None, None),
        "arrowdown" | "down" => (0x28, 125, None, None),
        "home" => (0x24, 115, None, None),
        "end" => (0x23, 119, None, None),
        "pageup" | "prior" => (0x21, 116, None, None),
        "pagedown" | "next" => (0x22, 121, None, None),
        "insert" => (0x2D, 0, None, None),
        "space" | " " => (0x20, 49, Some(' '), None),
        "shift" => (0x10, 56, None, Some(MODIFIER_SHIFT)),
        "control" | "ctrl" => (0x11, 59, None, Some(MODIFIER_CONTROL)),
        "alt" | "option" => (0x12, 58, None, Some(MODIFIER_ALT)),
        "meta" | "command" | "cmd" => (0x5B, 55, None, Some(MODIFIER_META)),
        _ => return None,
    };
    Some(Key {
        virtual_key,
        native_key,
        text,
        modifiers: 0,
        modifier,
    })
}

fn f_key(number: u8) -> Option<(i32, i32)> {
    const KEYS: [(i32, i32); 24] = [
        (0x70, 122),
        (0x71, 120),
        (0x72, 99),
        (0x73, 118),
        (0x74, 96),
        (0x75, 97),
        (0x76, 98),
        (0x77, 100),
        (0x78, 101),
        (0x79, 109),
        (0x7A, 103),
        (0x7B, 111),
        (0x7C, 105),
        (0x7D, 107),
        (0x7E, 113),
        (0x7F, 106),
        (0x80, 64),
        (0x81, 79),
        (0x82, 80),
        (0x83, 90),
        (0x84, 0),
        (0x85, 0),
        (0x86, 0),
        (0x87, 0),
    ];
    KEYS.get(usize::from(number.checked_sub(1)?)).copied()
}

fn letter_native(letter: char) -> Option<i32> {
    const KEYS: [i32; 26] = [
        0, 11, 8, 2, 14, 3, 5, 4, 34, 38, 40, 37, 46, 45, 31, 35, 12, 15, 1, 17, 32, 9, 13, 7, 16,
        6,
    ];
    match letter {
        'a'..='z' => KEYS.get(usize::from(letter as u8 - b'a')).copied(),
        _ => None,
    }
}

fn digit_native(digit: char) -> Option<i32> {
    const KEYS: [i32; 10] = [29, 18, 19, 20, 21, 23, 22, 26, 28, 25];
    match digit {
        '0'..='9' => KEYS.get(usize::from(digit as u8 - b'0')).copied(),
        _ => None,
    }
}

/// Parse one modifier name: alt, control/ctrl, meta/command/cmd, shift.
pub fn modifier(name: &str) -> Result<u32, String> {
    match name.to_ascii_lowercase().as_str() {
        "alt" | "option" => Ok(MODIFIER_ALT),
        "control" | "ctrl" => Ok(MODIFIER_CONTROL),
        "meta" | "command" | "cmd" => Ok(MODIFIER_META),
        "shift" => Ok(MODIFIER_SHIFT),
        other => Err(format!("{other:?} is not a pointer or key modifier")),
    }
}

pub fn modifiers<I, S>(names: I) -> Result<u32, String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut bits = 0;
    for name in names {
        bits |= modifier(name.as_ref())?;
    }
    Ok(bits)
}

pub fn button(name: &str) -> Result<MouseButtonType, String> {
    match name.to_ascii_lowercase().as_str() {
        "left" => Ok(MouseButtonType::LEFT),
        "middle" => Ok(MouseButtonType::MIDDLE),
        "right" => Ok(MouseButtonType::RIGHT),
        other => Err(format!("{other:?} is not a mouse button")),
    }
}

fn button_bit(button: MouseButtonType) -> u32 {
    if button == MouseButtonType::LEFT {
        BUTTON_LEFT
    } else if button == MouseButtonType::MIDDLE {
        BUTTON_MIDDLE
    } else {
        BUTTON_RIGHT
    }
}

fn buttons() -> [(MouseButtonType, u32); 3] {
    [
        (MouseButtonType::LEFT, BUTTON_LEFT),
        (MouseButtonType::MIDDLE, BUTTON_MIDDLE),
        (MouseButtonType::RIGHT, BUTTON_RIGHT),
    ]
}

fn key_event(key: &Key, event_type: KeyEventType, modifiers: u32, text: Option<char>) -> KeyEvent {
    let character = text.map_or(0, |character| character as u16);
    KeyEvent {
        type_: event_type,
        modifiers,
        windows_key_code: key.virtual_key,
        native_key_code: key.native_key,
        is_system_key: 0,
        character,
        unmodified_character: character,
        focus_on_editable_field: 1,
        ..KeyEvent::default()
    }
}

fn char_event(unit: u16, modifiers: u32) -> KeyEvent {
    KeyEvent {
        type_: KeyEventType::CHAR,
        modifiers,
        windows_key_code: 0,
        native_key_code: 0,
        is_system_key: 0,
        character: unit,
        unmodified_character: unit,
        focus_on_editable_field: 1,
        ..KeyEvent::default()
    }
}

/// Command/Control C, X or V would use the OS clipboard, which is outside
/// this path (INP-10 is conditional). Shift+Insert is the same on some
/// platforms. Page-only keys are still allowed, including Command+A/Z.
fn clipboard_shortcut(key: &Key, modifiers: u32) -> bool {
    let command = modifiers & (MODIFIER_META | MODIFIER_CONTROL) != 0;
    let letter = key.text.map(|character| character.to_ascii_lowercase());
    (command && matches!(letter, Some('c' | 'x' | 'v')))
        || (modifiers & (MODIFIER_SHIFT | MODIFIER_META | MODIFIER_CONTROL) != 0
            && key.virtual_key == 0x2D)
}

fn text_is_typable(text: &str) -> Result<(), String> {
    for character in text.chars() {
        if character.is_control() && !matches!(character, '\n' | '\r' | '\t') {
            return Err(
                "text contains a control character that native typing cannot insert".to_owned(),
            );
        }
    }
    Ok(())
}

fn modifier_keys(bits: u32) -> Vec<(u32, Key)> {
    const ORDER: [(u32, &str); 4] = [
        (MODIFIER_SHIFT, "Shift"),
        (MODIFIER_CONTROL, "Control"),
        (MODIFIER_ALT, "Alt"),
        (MODIFIER_META, "Meta"),
    ];
    ORDER
        .iter()
        .filter(|(bit, _)| bits & bit != 0)
        .filter_map(|(bit, name)| Key::parse(name).ok().map(|key| (*bit, key)))
        .collect()
}

fn release_keys<T: Transport + ?Sized>(
    transport: &T,
    keys: &[(u32, Key)],
    modifiers: u32,
) -> Result<(), String> {
    let mut remaining = modifiers;
    for (bit, key) in keys.iter().rev() {
        remaining &= !*bit;
        transport.key(&key_event(key, KeyEventType::KEYUP, remaining, None))?;
    }
    Ok(())
}

/// A left/right/middle click. Each count is a separate press/release pair, as
/// a person's double or triple click is; the page sees clickCount 1, then 2,
/// then 3. A failed or cancelled release leaves the button in `state` for
/// `release_all`.
pub fn click<T: Transport + ?Sized, G: Gate + ?Sized>(
    state: &mut InputState,
    input: &Input<'_, T, G>,
    click: Click,
) -> Receipt {
    if let Some(stop) = input.stopped() {
        return Receipt::not_executed(stop.reason());
    }
    if !(1..=3).contains(&click.count) {
        return Receipt::not_executed("a click count must be 1, 2 or 3");
    }
    let point = match input.point(click.point) {
        Ok(point) => point,
        Err(reason) => return Receipt::not_executed(reason),
    };
    let move_event = MouseEvent {
        x: point.0,
        y: point.1,
        modifiers: state.modifiers | state.buttons | click.modifiers,
    };
    if let Err(reason) = input.transport.mouse_move(&move_event, false) {
        return Receipt::not_executed(format!("the pointer move failed: {reason}"));
    }
    state.remember(point);

    let button = click.button;
    let bit = button_bit(button);
    if state.buttons & bit != 0 {
        return Receipt::not_executed("that mouse button is already held");
    }
    for count in 1..=i32::from(click.count) {
        let press = MouseEvent {
            x: point.0,
            y: point.1,
            modifiers: state.modifiers | state.buttons | click.modifiers | bit,
        };
        if let Err(reason) = input.transport.mouse_click(&press, button, false, count) {
            state.press_button(button);
            return Receipt::unknown(format!(
                "the mouse press may have reached the page: {reason}"
            ));
        }
        state.press_button(button);
        if let Some(stop) = input.stopped() {
            let released = if stop == Stop::Changed {
                state.document_lost(input.transport);
                "; the page changed and its held input was reset".to_owned()
            } else {
                let report = state.release_all(input.transport);
                format!(
                    "; the held button was released ({} releases)",
                    report.buttons
                )
            };
            return Receipt::partial(
                format!(
                    "{} after {} of {} clicks{released}",
                    stop.reason(),
                    count - 1,
                    click.count
                ),
                usize::try_from(count - 1).unwrap_or(0),
                usize::from(click.count),
            );
        }
        let release = MouseEvent {
            x: point.0,
            y: point.1,
            modifiers: state.modifiers | click.modifiers | (state.buttons & !bit),
        };
        if let Err(reason) = input.transport.mouse_click(&release, button, true, count) {
            return Receipt::unknown(format!(
                "the mouse release failed; the button is held: {reason}"
            ));
        }
        state.release_button(button);
        if let Some(stop) = input.stopped() {
            if count < i32::from(click.count) {
                return Receipt::partial(
                    format!("{} after {count} of {} clicks", stop.reason(), click.count),
                    usize::try_from(count).unwrap_or(0),
                    usize::from(click.count),
                );
            }
        }
    }
    Receipt::done(usize::from(click.count), usize::from(click.count))
}

/// Move the page's pointer without pressing a button. The OS cursor does not
/// move, and a held button from `InputState` stays in the event's modifier bits.
pub fn hover<T: Transport + ?Sized, G: Gate + ?Sized>(
    state: &InputState,
    input: &Input<'_, T, G>,
    hover: Hover,
) -> Receipt {
    if let Some(stop) = input.stopped() {
        return Receipt::not_executed(stop.reason());
    }
    let event = match input.mouse(
        hover.point,
        state.modifiers | state.buttons | hover.modifiers,
    ) {
        Ok(event) => event,
        Err(reason) => return Receipt::not_executed(reason),
    };
    match input.transport.mouse_move(&event, false) {
        Ok(()) => Receipt::done(1, 1),
        Err(reason) => Receipt::not_executed(format!("the pointer move failed: {reason}")),
    }
}

/// Hold a pointer button at a point. The point is moved to first, as a person's
/// press starts where the pointer already is.
pub fn pointer_down<T: Transport + ?Sized, G: Gate + ?Sized>(
    state: &mut InputState,
    input: &Input<'_, T, G>,
    point: CssPoint,
    button: MouseButtonType,
    modifiers: u32,
) -> Receipt {
    if let Some(stop) = input.stopped() {
        return Receipt::not_executed(stop.reason());
    }
    if state.buttons & button_bit(button) != 0 {
        return Receipt::not_executed("that mouse button is already held");
    }
    let move_event = match input.mouse(point, state.modifiers | state.buttons | modifiers) {
        Ok(event) => event,
        Err(reason) => return Receipt::not_executed(reason),
    };
    if let Err(reason) = input.transport.mouse_move(&move_event, false) {
        return Receipt::not_executed(format!("the pointer move failed: {reason}"));
    }
    state.remember((move_event.x, move_event.y));
    let press = MouseEvent {
        x: move_event.x,
        y: move_event.y,
        modifiers: state.modifiers | state.buttons | modifiers | button_bit(button),
    };
    if let Err(reason) = input.transport.mouse_click(&press, button, false, 1) {
        state.press_button(button);
        return Receipt::unknown(format!(
            "the mouse press may have reached the page: {reason}"
        ));
    }
    state.press_button(button);
    Receipt::done(1, 1)
}

/// Release a held pointer button at a point. A cancel after ownership/doc
/// loss releases the local state instead of sending an up into a new document.
pub fn pointer_up<T: Transport + ?Sized, G: Gate + ?Sized>(
    state: &mut InputState,
    input: &Input<'_, T, G>,
    point: CssPoint,
    button: MouseButtonType,
    modifiers: u32,
) -> Receipt {
    if let Some(stop) = input.stopped() {
        if state.buttons & button_bit(button) != 0 {
            if stop == Stop::Changed {
                state.document_lost(input.transport);
            } else {
                state.release_all(input.transport);
            }
        }
        return Receipt::not_executed(stop.reason());
    }
    let event = match input.mouse(
        point,
        state.modifiers | modifiers | (state.buttons & !button_bit(button)),
    ) {
        Ok(event) => event,
        Err(reason) => {
            if state.buttons & button_bit(button) != 0 {
                let report = state.release_all(input.transport);
                return Receipt::unknown(format!(
                    "{reason}; the held button was released at its last point ({} releases)",
                    report.buttons
                ));
            }
            return Receipt::not_executed(reason);
        }
    };
    state.remember((event.x, event.y));
    match input.transport.mouse_click(&event, button, true, 1) {
        Ok(()) => {
            state.release_button(button);
            Receipt::done(1, 1)
        }
        Err(reason) => Receipt::unknown(format!(
            "the mouse release failed; the button may still be held: {reason}"
        )),
    }
}

/// A wheel step in DIP pixels at the point under the page pointer. The
/// precision flag marks the deltas as pixels rather than OS wheel lines.
pub fn wheel<T: Transport + ?Sized, G: Gate + ?Sized>(
    state: &InputState,
    input: &Input<'_, T, G>,
    wheel: Wheel,
) -> Receipt {
    if let Some(stop) = input.stopped() {
        return Receipt::not_executed(stop.reason());
    }
    if !wheel.delta_x.is_finite()
        || !wheel.delta_y.is_finite()
        || wheel.delta_x.abs() > 3000.0
        || wheel.delta_y.abs() > 3000.0
        || (wheel.delta_x.round() == 0.0 && wheel.delta_y.round() == 0.0)
    {
        return Receipt::not_executed("a wheel step needs a finite non-zero page delta");
    }
    let event = match input.mouse(
        wheel.point,
        state.modifiers | state.buttons | wheel.modifiers | WHEEL_PRECISION,
    ) {
        Ok(event) => event,
        Err(reason) => return Receipt::not_executed(reason),
    };
    let delta_x = wheel.delta_x.round() as i32;
    let delta_y = wheel.delta_y.round() as i32;
    match input.transport.mouse_wheel(&event, delta_x, delta_y) {
        Ok(()) => Receipt::done(1, 1),
        Err(reason) => Receipt::not_executed(format!("the wheel step failed: {reason}")),
    }
}

fn clear_for_replace<T: Transport + ?Sized, G: Gate + ?Sized>(
    state: &mut InputState,
    input: &Input<'_, T, G>,
    total: usize,
) -> Option<Receipt> {
    let selected = select_all(input);
    if !selected.is_done() {
        return Some(Receipt::not_executed(format!(
            "the field could not be selected for replacement: {}",
            selected.reason.unwrap_or_default()
        )));
    }
    let delete = match Key::parse("Delete") {
        Ok(key) => key,
        Err(reason) => return Some(Receipt::not_executed(reason)),
    };
    match press(state, input, delete, 0) {
        receipt if receipt.is_done() => None,
        receipt => Some(Receipt::partial(
            format!(
                "the old text was selected but not cleared: {}",
                receipt.reason.unwrap_or_default()
            ),
            0,
            total,
        )),
    }
}

fn type_unicode<T: Transport + ?Sized, G: Gate + ?Sized>(
    state: &InputState,
    input: &Input<'_, T, G>,
    character: char,
    index: usize,
    delivered: usize,
    total: usize,
) -> Result<(), Receipt> {
    let mut units = [0u16; 2];
    let len = character.encode_utf16(&mut units).len();
    for (unit_index, unit) in units[..len].iter().copied().enumerate() {
        if let Some(stop) = input.stopped() {
            let detail = if unit_index > 0 {
                "; the page may hold a partial character"
            } else {
                ""
            };
            return Err(Receipt::partial(
                format!(
                    "{} after {delivered} of {total} characters{detail}",
                    stop.reason()
                ),
                delivered,
                total,
            ));
        }
        if let Err(reason) = input.transport.key(&char_event(unit, state.modifiers)) {
            if unit_index > 0 {
                return Err(Receipt::partial(
                    format!(
                        "the character at {} was only partly sent: {reason}",
                        index + 1
                    ),
                    delivered,
                    total,
                ));
            }
            return Err(partial_after(reason, delivered, total));
        }
    }
    Ok(())
}

/// Type text into the page's current focused editor. ASCII takes a raw key
/// down, a character event and a key up so keydown-driven editors work. A
/// line break is a `KEYEVENT_CHAR`, like T3's `insertText`, so Enter does not
/// submit a form. Other text (including non-BMP characters as two UTF-16 code
/// units) is a run of character events. This is text insertion, not an IME
/// composition. A deadline or cancel after some characters returns a partial
/// receipt with the number delivered.
pub fn type_text<T: Transport + ?Sized, G: Gate + ?Sized>(
    state: &mut InputState,
    input: &Input<'_, T, G>,
    text: &str,
    replace: bool,
) -> Receipt {
    if let Err(reason) = text_is_typable(text) {
        return Receipt::not_executed(reason);
    }
    if let Some(stop) = input.stopped() {
        return Receipt::not_executed(stop.reason());
    }
    if state.modifiers & (MODIFIER_SHIFT | MODIFIER_CONTROL | MODIFIER_ALT | MODIFIER_META) != 0 {
        return Receipt::not_executed("a keyboard modifier is held; release it before typing text");
    }
    if !state.keys.is_empty() {
        return Receipt::not_executed("a key is held; release it before typing text");
    }
    let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
    let characters: Vec<char> = normalized.chars().collect();
    let total = characters.len();

    if replace {
        if let Some(receipt) = clear_for_replace(state, input, total) {
            return receipt;
        }
    }

    let mut delivered = 0;
    for (index, character) in characters.iter().copied().enumerate() {
        if let Some(stop) = input.stopped() {
            return Receipt::partial(
                format!("{} after {delivered} of {total} characters", stop.reason()),
                delivered,
                total,
            );
        }
        if character == '\n' || character == '\t' {
            if let Err(reason) = input
                .transport
                .key(&char_event(character as u16, state.modifiers))
            {
                return partial_after(reason, delivered, total);
            }
            delivered += 1;
            continue;
        }
        if character.is_ascii() {
            if let Some(key) = Key::character(character) {
                let receipt = press(state, input, key, 0);
                if !receipt.is_done() {
                    return match receipt.status {
                        ReceiptStatus::NotExecuted if delivered == 0 => Receipt::not_executed(
                            receipt
                                .reason
                                .unwrap_or_else(|| "the character was not sent".to_owned()),
                        ),
                        _ => Receipt::partial(
                            receipt.reason.unwrap_or_else(|| {
                                "native typing stopped after some characters".to_owned()
                            }),
                            delivered,
                            total,
                        ),
                    };
                }
                delivered += 1;
                continue;
            }
            return Receipt::not_executed(format!("{character:?} is not a native printable key"));
        }

        if let Err(receipt) = type_unicode(state, input, character, index, delivered, total) {
            return receipt;
        }
        delivered += 1;
    }
    Receipt::done(delivered, total)
}

fn partial_after(reason: String, delivered: usize, total: usize) -> Receipt {
    if delivered == 0 {
        Receipt::not_executed(reason)
    } else {
        Receipt::partial(
            format!("{reason} after {delivered} of {total} characters"),
            delivered,
            total,
        )
    }
}

/// Press one browser-only key with its modifiers. Modifier keys that are not
/// already held are pressed and released around the key, as a chord does, so
/// the page sees the modifier key events too. Control/Alt/Meta chords do not
/// send a character event. A failure after the key down releases everything it
/// sent.
pub fn press<T: Transport + ?Sized, G: Gate + ?Sized>(
    state: &mut InputState,
    input: &Input<'_, T, G>,
    key: Key,
    modifiers: u32,
) -> Receipt {
    let all = state.modifiers | modifiers | key.modifiers | key.modifier.unwrap_or(0);
    if clipboard_shortcut(&key, all) {
        return Receipt::not_executed(
            "clipboard shortcuts are outside this input path; use the page's own edit controls",
        );
    }
    let synthetic_bits = all & !state.modifiers & !key.modifier.unwrap_or(0);
    let synthetic: Vec<(u32, Key)> = modifier_keys(synthetic_bits);
    let mut active = state.modifiers;
    let mut sent_modifiers = Vec::new();

    for (bit, modifier) in &synthetic {
        if let Some(stop) = input.stopped() {
            let _ = release_keys(input.transport, &sent_modifiers, active);
            return Receipt::not_executed(stop.reason());
        }
        active |= bit;
        if let Err(reason) =
            input
                .transport
                .key(&key_event(modifier, KeyEventType::RAWKEYDOWN, active, None))
        {
            let _ = release_keys(input.transport, &sent_modifiers, active);
            return Receipt::not_executed(format!("the modifier key down failed: {reason}"));
        }
        sent_modifiers.push((*bit, *modifier));
    }

    if let Some(stop) = input.stopped() {
        let _ = release_keys(input.transport, &sent_modifiers, active);
        return Receipt::not_executed(stop.reason());
    }
    if let Err(reason) = input
        .transport
        .key(&key_event(&key, KeyEventType::RAWKEYDOWN, all, None))
    {
        let _ = release_keys(input.transport, &sent_modifiers, active);
        return Receipt::not_executed(format!("the key down failed: {reason}"));
    }

    let mut failure = None;
    if all & (MODIFIER_CONTROL | MODIFIER_ALT | MODIFIER_META) == 0 {
        if let Some(text) = key.text {
            if let Some(stop) = input.stopped() {
                failure = Some(Receipt::partial(stop.reason(), 1, 1));
            } else if let Err(reason) =
                input
                    .transport
                    .key(&key_event(&key, KeyEventType::CHAR, all, Some(text)))
            {
                failure = Some(Receipt::unknown(format!(
                    "the key down reached the page but its character did not: {reason}"
                )));
            }
        }
    }
    if failure.is_none() {
        if let Some(stop) = input.stopped() {
            failure = Some(Receipt::partial(stop.reason(), 1, 1));
        }
    }
    if let Err(reason) = input
        .transport
        .key(&key_event(&key, KeyEventType::KEYUP, all, None))
    {
        state.add_key(key);
        let _ = release_keys(input.transport, &sent_modifiers, active);
        return receipt_or_unknown(
            failure,
            format!("the key up failed; the key is held: {reason}"),
        );
    }
    if let Err(reason) = release_keys(input.transport, &sent_modifiers, active) {
        for (_, modifier) in &sent_modifiers {
            state.add_key(*modifier);
        }
        return receipt_or_unknown(
            failure,
            format!("a modifier key up failed; it is held: {reason}"),
        );
    }
    match failure {
        Some(receipt) => receipt,
        None => Receipt::done(1, 1),
    }
}

fn receipt_or_unknown(failure: Option<Receipt>, reason: String) -> Receipt {
    match failure {
        Some(mut receipt) => {
            receipt.status = ReceiptStatus::OutcomeUnknown;
            receipt.reason = Some(reason);
            receipt
        }
        None => Receipt::unknown(reason),
    }
}

/// Parse and press a browser key name.
pub fn press_key<T: Transport + ?Sized, G: Gate + ?Sized>(
    state: &mut InputState,
    input: &Input<'_, T, G>,
    name: &str,
    modifiers: u32,
) -> Receipt {
    match Key::parse(name) {
        Ok(key) => press(state, input, key, modifiers),
        Err(reason) => Receipt::not_executed(reason),
    }
}

/// Hold a key down for a later chord. Keys held here are released by
/// `release_all`/`document_lost`; a page cannot leave a modifier behind.
pub fn key_down<T: Transport + ?Sized, G: Gate + ?Sized>(
    state: &mut InputState,
    input: &Input<'_, T, G>,
    key: Key,
    modifiers: u32,
) -> Receipt {
    if let Some(stop) = input.stopped() {
        return Receipt::not_executed(stop.reason());
    }
    if state.keys.contains(&key) {
        return Receipt::not_executed("that key is already held");
    }
    let all = state.modifiers | modifiers | key.modifiers | key.modifier.unwrap_or(0);
    if clipboard_shortcut(&key, all) {
        return Receipt::not_executed(
            "clipboard shortcuts are outside this input path; use the page's own edit controls",
        );
    }
    if let Err(reason) = input
        .transport
        .key(&key_event(&key, KeyEventType::RAWKEYDOWN, all, None))
    {
        return Receipt::not_executed(format!("the key down failed: {reason}"));
    }
    state.add_key(key);
    Receipt::done(1, 1)
}

/// Release a held key even if the command was cancelled; a key up cannot type.
pub fn key_up<T: Transport + ?Sized, G: Gate + ?Sized>(
    state: &mut InputState,
    input: &Input<'_, T, G>,
    key: Key,
) -> Receipt {
    let modifiers = state.modifiers & !key.modifier.unwrap_or(0);
    state.remove_key(&key);
    match input
        .transport
        .key(&key_event(&key, KeyEventType::KEYUP, modifiers, None))
    {
        Ok(()) => Receipt::done(1, 1),
        Err(reason) => {
            state.add_key(key);
            Receipt::unknown(format!(
                "the key up failed; the key may still be held: {reason}"
            ))
        }
    }
}

/// Native select-all in the focused editor. This is a `Frame` edit command,
/// not a synthetic DOM event and not the OS clipboard.
pub fn select_all<T: Transport + ?Sized, G: Gate + ?Sized>(input: &Input<'_, T, G>) -> Receipt {
    edit(input, EDIT_SELECT_ALL)
}

/// Native editor undo. A `type_text` call is undone by this CEF edit command,
/// not by a value setter or a synthetic keyboard shortcut.
pub fn undo<T: Transport + ?Sized, G: Gate + ?Sized>(input: &Input<'_, T, G>) -> Receipt {
    edit(input, EDIT_UNDO)
}

pub fn redo<T: Transport + ?Sized, G: Gate + ?Sized>(input: &Input<'_, T, G>) -> Receipt {
    edit(input, EDIT_REDO)
}

fn edit<T: Transport + ?Sized, G: Gate + ?Sized>(
    input: &Input<'_, T, G>,
    command: &str,
) -> Receipt {
    if let Some(stop) = input.stopped() {
        return Receipt::not_executed(stop.reason());
    }
    match input.transport.edit(command) {
        Ok(()) => Receipt::done(1, 1),
        Err(reason) => Receipt::not_executed(format!("the edit command failed: {reason}")),
    }
}

fn drag_step<T: Transport + ?Sized, G: Gate + ?Sized>(
    state: &mut InputState,
    input: &Input<'_, T, G>,
    drag: Drag,
    step: i32,
    delivered: usize,
) -> Result<(), Receipt> {
    let total = usize::from(drag.steps);
    let fraction = f64::from(step) / f64::from(drag.steps);
    let point = match CssPoint::new(
        drag.source.x + (drag.target.x - drag.source.x) * fraction,
        drag.source.y + (drag.target.y - drag.source.y) * fraction,
    ) {
        Ok(point) => point,
        Err(reason) => {
            let released = release_drag(state, input.transport, drag, Stop::Cancelled);
            return Err(Receipt::partial(
                format!("the drag point was invalid: {reason}{released}"),
                delivered,
                total,
            ));
        }
    };
    let event = match input.mouse(point, state.modifiers | drag.modifiers | state.buttons) {
        Ok(event) => event,
        Err(reason) => {
            let released = release_drag(state, input.transport, drag, Stop::Cancelled);
            return Err(Receipt::partial(
                format!("the drag point was outside the page: {reason}{released}"),
                delivered,
                total,
            ));
        }
    };
    if let Err(reason) = input.transport.mouse_move(&event, false) {
        let released = release_drag(state, input.transport, drag, Stop::Cancelled);
        return Err(Receipt::unknown(format!(
            "the drag move failed after {delivered} of {} moves{released}: {reason}",
            drag.steps
        )));
    }
    state.remember((event.x, event.y));
    Ok(())
}

/// Drag a pointer from source to target with a held button. The button is
/// released on success, cancel, drift or a transport failure. A document
/// change uses `document_lost` instead of an up into the new document.
pub fn drag<T: Transport + ?Sized, G: Gate + ?Sized>(
    state: &mut InputState,
    input: &Input<'_, T, G>,
    drag: Drag,
) -> Receipt {
    if let Some(stop) = input.stopped() {
        return Receipt::not_executed(stop.reason());
    }
    if !(1..=20).contains(&drag.steps) {
        return Receipt::not_executed("a drag needs 1 to 20 moves");
    }
    let source = match input.point(drag.source) {
        Ok(point) => point,
        Err(reason) => return Receipt::not_executed(reason),
    };
    if let Err(reason) = input.point(drag.target) {
        return Receipt::not_executed(reason);
    }
    if state.buttons != 0 {
        return Receipt::not_executed("another mouse button is already held");
    }
    let button = drag.button;
    let bit = button_bit(button);
    let move_event = MouseEvent {
        x: source.0,
        y: source.1,
        modifiers: state.modifiers | drag.modifiers | state.buttons,
    };
    if let Err(reason) = input.transport.mouse_move(&move_event, false) {
        return Receipt::not_executed(format!("the pointer move failed: {reason}"));
    }
    state.remember(source);
    let press = MouseEvent {
        x: source.0,
        y: source.1,
        modifiers: state.modifiers | drag.modifiers | state.buttons | bit,
    };
    if let Err(reason) = input.transport.mouse_click(&press, button, false, 1) {
        state.press_button(button);
        return Receipt::unknown(format!(
            "the drag press may have reached the page: {reason}"
        ));
    }
    state.press_button(button);

    let mut delivered = 0;
    for step in 1..=i32::from(drag.steps) {
        if let Some(stop) = input.stopped() {
            let released = release_drag(state, input.transport, drag, stop);
            return Receipt::partial(
                format!(
                    "{} after {delivered} of {} drag moves{}",
                    stop.reason(),
                    drag.steps,
                    released
                ),
                delivered,
                usize::from(drag.steps),
            );
        }
        if let Err(receipt) = drag_step(state, input, drag, step, delivered) {
            return receipt;
        }
        delivered += 1;
    }

    let release = MouseEvent {
        x: state.point.unwrap_or(source).0,
        y: state.point.unwrap_or(source).1,
        modifiers: state.modifiers | drag.modifiers | (state.buttons & !bit),
    };
    if let Err(reason) = input.transport.mouse_click(&release, button, true, 1) {
        return Receipt::unknown(format!(
            "the drag ended but its button release failed; the button is held: {reason}"
        ));
    }
    state.release_button(button);
    Receipt::done(delivered, usize::from(drag.steps))
}

fn release_drag<T: Transport + ?Sized>(
    state: &mut InputState,
    transport: &T,
    drag: Drag,
    stop: Stop,
) -> String {
    if stop == Stop::Changed {
        let report = state.document_lost(transport);
        return format!(
            "; the page changed and its held input was reset ({} key releases)",
            report.keys
        );
    }
    let point = state.point.unwrap_or((0, 0));
    let bit = button_bit(drag.button);
    let event = MouseEvent {
        x: point.0,
        y: point.1,
        modifiers: state.modifiers | drag.modifiers | (state.buttons & !bit),
    };
    match transport.mouse_click(&event, drag.button, true, 1) {
        Ok(()) => {
            state.release_button(drag.button);
            "; the held button was released".to_owned()
        }
        Err(reason) => format!("; the held button could not be released: {reason}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::{Cell, RefCell};

    #[derive(Clone, Debug, PartialEq, Eq)]
    enum Call {
        Move {
            x: i32,
            y: i32,
            modifiers: u32,
        },
        Click {
            x: i32,
            y: i32,
            modifiers: u32,
            button: MouseButtonType,
            up: bool,
            count: i32,
        },
        Wheel {
            x: i32,
            y: i32,
            delta_x: i32,
            delta_y: i32,
        },
        Key {
            event_type: u32,
            modifiers: u32,
            virtual_key: i32,
            native_key: i32,
            character: u16,
        },
        Edit(&'static str),
        CaptureLost,
    }

    #[derive(Default)]
    struct Fake {
        calls: RefCell<Vec<Call>>,
        fail_at: Cell<Option<usize>>,
    }

    impl Fake {
        fn calls(&self) -> Vec<Call> {
            self.calls.borrow().clone()
        }

        fn fail_next(&self, index: usize) {
            self.fail_at.set(Some(index));
        }

        fn record(&self, call: Call) -> Result<(), String> {
            let index = self.calls.borrow().len();
            self.calls.borrow_mut().push(call);
            if self.fail_at.get() == Some(index) {
                self.fail_at.set(None);
                return Err("injected transport failure".to_owned());
            }
            Ok(())
        }
    }

    impl Transport for Fake {
        fn mouse_move(&self, event: &MouseEvent, _leave: bool) -> Result<(), String> {
            self.record(Call::Move {
                x: event.x,
                y: event.y,
                modifiers: event.modifiers,
            })
        }

        fn mouse_click(
            &self,
            event: &MouseEvent,
            button: MouseButtonType,
            up: bool,
            count: i32,
        ) -> Result<(), String> {
            self.record(Call::Click {
                x: event.x,
                y: event.y,
                modifiers: event.modifiers,
                button,
                up,
                count,
            })
        }

        fn mouse_wheel(
            &self,
            event: &MouseEvent,
            delta_x: i32,
            delta_y: i32,
        ) -> Result<(), String> {
            self.record(Call::Wheel {
                x: event.x,
                y: event.y,
                delta_x,
                delta_y,
            })
        }

        fn key(&self, event: &KeyEvent) -> Result<(), String> {
            self.record(Call::Key {
                event_type: event.type_.get_raw(),
                modifiers: event.modifiers,
                virtual_key: event.windows_key_code,
                native_key: event.native_key_code,
                character: event.character,
            })
        }

        fn edit(&self, command: &str) -> Result<(), String> {
            let command = match command {
                EDIT_SELECT_ALL => EDIT_SELECT_ALL,
                EDIT_UNDO => EDIT_UNDO,
                EDIT_REDO => EDIT_REDO,
                _ => "unknown",
            };
            self.record(Call::Edit(command))
        }

        fn capture_lost(&self) -> Result<(), String> {
            self.record(Call::CaptureLost)
        }
    }

    struct FixedGate {
        generation: u64,
        cancelled: Cell<bool>,
        expired: Cell<bool>,
    }

    impl FixedGate {
        fn new() -> Self {
            Self {
                generation: 7,
                cancelled: Cell::new(false),
                expired: Cell::new(false),
            }
        }
    }

    impl Gate for FixedGate {
        fn generation(&self) -> u64 {
            self.generation
        }

        fn cancelled(&self) -> bool {
            self.cancelled.get()
        }

        fn expired(&self) -> bool {
            self.expired.get()
        }
    }

    struct DriftGate {
        current: Cell<u64>,
        reads: Cell<usize>,
        drift_after: usize,
    }

    impl Gate for DriftGate {
        fn generation(&self) -> u64 {
            let reads = self.reads.get() + 1;
            self.reads.set(reads);
            if reads > self.drift_after {
                self.current.set(99);
            }
            self.current.get()
        }

        fn cancelled(&self) -> bool {
            false
        }

        fn expired(&self) -> bool {
            false
        }
    }

    struct CancelGate {
        checks: Cell<usize>,
        cancel_after: usize,
    }

    impl Gate for CancelGate {
        fn generation(&self) -> u64 {
            7
        }

        fn cancelled(&self) -> bool {
            let checks = self.checks.get() + 1;
            self.checks.set(checks);
            checks > self.cancel_after
        }

        fn expired(&self) -> bool {
            false
        }
    }

    fn viewport() -> Viewport {
        match Viewport::new(800.0, 600.0) {
            Ok(viewport) => viewport,
            Err(reason) => panic!("{reason}"),
        }
    }

    fn point(x: f64, y: f64) -> CssPoint {
        match CssPoint::new(x, y) {
            Ok(point) => point,
            Err(reason) => panic!("{reason}"),
        }
    }

    fn command_input<'a, T: Transport + ?Sized, G: Gate + ?Sized>(
        transport: &'a T,
        gate: &'a G,
    ) -> Input<'a, T, G> {
        Input::new(transport, gate, 7, viewport())
    }

    fn click_calls(calls: &[Call]) -> Vec<&Call> {
        calls
            .iter()
            .filter(|call| matches!(call, Call::Click { .. }))
            .collect()
    }

    #[test]
    fn click_uses_css_point_button_count_and_modifiers() {
        let fake = Fake::default();
        let gate = FixedGate::new();
        let input = command_input(&fake, &gate);
        let mut state = InputState::default();
        let spec = match Click::new(
            point(100.4, 50.6),
            MouseButtonType::RIGHT,
            2,
            MODIFIER_SHIFT,
        ) {
            Ok(spec) => spec,
            Err(reason) => panic!("{reason}"),
        };
        let receipt = click(&mut state, &input, spec);
        assert!(receipt.is_done());
        let calls = fake.calls();
        assert_eq!(
            calls.first(),
            Some(&Call::Move {
                x: 100,
                y: 51,
                modifiers: MODIFIER_SHIFT
            })
        );
        let clicks = click_calls(&calls);
        assert_eq!(clicks.len(), 4);
        let mut pressed = 0;
        let mut released = 0;
        for call in &clicks {
            if let Call::Click { up, .. } = call {
                if *up {
                    released += 1
                } else {
                    pressed += 1
                }
            }
        }
        assert_eq!(pressed, 2, "two presses for a double click");
        assert_eq!(released, 2);
        assert!(clicks.iter().any(|call| matches!(
            call,
            Call::Click {
                count: 2,
                modifiers,
                ..
            } if *modifiers & BUTTON_RIGHT != 0
        )));
    }

    #[test]
    fn click_rejects_a_point_outside_the_layout_without_a_transport_call() {
        let fake = Fake::default();
        let gate = FixedGate::new();
        let input = command_input(&fake, &gate);
        let mut state = InputState::default();
        let spec = match Click::new(point(800.0, 10.0), MouseButtonType::LEFT, 1, 0) {
            Ok(spec) => spec,
            Err(reason) => panic!("{reason}"),
        };
        let receipt = click(&mut state, &input, spec);
        assert_eq!(receipt.status, ReceiptStatus::NotExecuted);
        assert!(fake.calls().is_empty());
    }

    #[test]
    fn a_failed_release_keeps_the_button_for_release_all() {
        let fake = Fake::default();
        let gate = FixedGate::new();
        let input = command_input(&fake, &gate);
        let mut state = InputState::default();
        fake.fail_next(2); // Move, press, then the release fails.
        let spec = match Click::new(point(10.0, 20.0), MouseButtonType::LEFT, 1, 0) {
            Ok(spec) => spec,
            Err(reason) => panic!("{reason}"),
        };
        let receipt = click(&mut state, &input, spec);
        assert_eq!(receipt.status, ReceiptStatus::OutcomeUnknown);
        assert!(state.held());
        let report = state.release_all(&fake);
        assert_eq!(report.buttons, 1);
        assert!(!state.held());
        let calls = fake.calls();
        assert!(calls.iter().any(|call| matches!(
            call,
            Call::Click {
                up: true,
                button: MouseButtonType::LEFT,
                ..
            }
        )));
    }

    #[test]
    fn a_failed_release_all_keeps_the_button_for_a_retry() {
        let fake = Fake::default();
        let gate = FixedGate::new();
        let input = command_input(&fake, &gate);
        let mut state = InputState::default();
        assert!(pointer_down(
            &mut state,
            &input,
            point(10.0, 10.0),
            MouseButtonType::LEFT,
            0
        )
        .is_done());
        fake.fail_next(2); // The release-all mouse up.
        let report = state.release_all(&fake);
        assert_eq!(report.failed, 1);
        assert!(state.held());
        let retry = state.release_all(&fake);
        assert_eq!(retry.buttons, 1);
        assert!(!state.held());
    }

    #[test]
    fn drift_before_a_click_sends_nothing() {
        let fake = Fake::default();
        let gate = DriftGate {
            current: Cell::new(7),
            reads: Cell::new(0),
            drift_after: 0,
        };
        let input = command_input(&fake, &gate);
        let mut state = InputState::default();
        let spec = match Click::new(point(10.0, 20.0), MouseButtonType::LEFT, 1, 0) {
            Ok(spec) => spec,
            Err(reason) => panic!("{reason}"),
        };
        let receipt = click(&mut state, &input, spec);
        assert_eq!(receipt.status, ReceiptStatus::NotExecuted);
        assert!(fake.calls().is_empty());
    }

    #[test]
    fn a_click_does_not_send_its_release_into_a_new_document() {
        let fake = Fake::default();
        let gate = DriftGate {
            current: Cell::new(7),
            reads: Cell::new(0),
            drift_after: 1,
        };
        let input = command_input(&fake, &gate);
        let mut state = InputState::default();
        let spec = match Click::new(point(10.0, 20.0), MouseButtonType::LEFT, 1, 0) {
            Ok(spec) => spec,
            Err(reason) => panic!("{reason}"),
        };
        let receipt = click(&mut state, &input, spec);
        assert_eq!(receipt.status, ReceiptStatus::Partial);
        assert!(!state.held());
        let calls = fake.calls();
        assert!(calls.contains(&Call::CaptureLost));
        assert!(!calls
            .iter()
            .any(|call| matches!(call, Call::Click { up: true, .. })));
    }

    #[test]
    fn typing_reports_the_characters_sent_before_drift() {
        let fake = Fake::default();
        let gate = DriftGate {
            current: Cell::new(7),
            reads: Cell::new(0),
            drift_after: 9,
        };
        let input = command_input(&fake, &gate);
        let mut state = InputState::default();
        let receipt = type_text(&mut state, &input, "abcd", false);
        assert_eq!(receipt.status, ReceiptStatus::Partial);
        assert_eq!(receipt.delivered, 2);
        assert_eq!(receipt.total, 4);
    }

    #[test]
    fn typing_uses_key_events_for_ascii_and_char_events_for_unicode() {
        let fake = Fake::default();
        let gate = FixedGate::new();
        let input = command_input(&fake, &gate);
        let mut state = InputState::default();
        let receipt = type_text(&mut state, &input, "aé", false);
        assert!(receipt.is_done());
        let calls = fake.calls();
        assert!(matches!(
            calls.first(),
            Some(Call::Key { event_type, .. })
                if *event_type == KeyEventType::RAWKEYDOWN.get_raw()
        ));
        assert!(calls.iter().any(|call| matches!(
            call,
            Call::Key {
                event_type,
                character: 0x00E9,
                ..
            } if *event_type == KeyEventType::CHAR.get_raw()
        )));
    }

    #[test]
    fn type_text_sends_surrogate_units_and_reports_partial_between_them() {
        let fake = Fake::default();
        let gate = FixedGate::new();
        let input = command_input(&fake, &gate);
        let mut state = InputState::default();
        let receipt = type_text(&mut state, &input, "😀", false);
        assert!(receipt.is_done());
        let chars: Vec<u16> = fake
            .calls()
            .iter()
            .filter_map(|call| match call {
                Call::Key {
                    event_type,
                    character,
                    ..
                } if *event_type == KeyEventType::CHAR.get_raw() => Some(*character),
                _ => None,
            })
            .collect();
        assert_eq!(chars, vec![0xD83D, 0xDE00]);

        let fake = Fake::default();
        let gate = DriftGate {
            current: Cell::new(7),
            reads: Cell::new(0),
            drift_after: 3,
        };
        let input = command_input(&fake, &gate);
        let mut state = InputState::default();
        let receipt = type_text(&mut state, &input, "😀", false);
        assert_eq!(receipt.status, ReceiptStatus::Partial);
        assert_eq!(receipt.delivered, 0);
        assert!(receipt
            .reason
            .as_deref()
            .is_some_and(|reason| reason.contains("partial character")));
    }

    #[test]
    fn type_text_replaces_through_native_select_all_and_delete() {
        let fake = Fake::default();
        let gate = FixedGate::new();
        let input = command_input(&fake, &gate);
        let mut state = InputState::default();
        let receipt = type_text(&mut state, &input, "x", true);
        assert!(receipt.is_done());
        let calls = fake.calls();
        assert_eq!(calls.first(), Some(&Call::Edit(EDIT_SELECT_ALL)));
        assert!(calls.iter().any(|call| matches!(
            call,
            Call::Key {
                virtual_key: 0x2E,
                ..
            }
        )));
    }

    #[test]
    fn a_newline_is_text_not_an_enter_key() {
        let fake = Fake::default();
        let gate = FixedGate::new();
        let input = command_input(&fake, &gate);
        let mut state = InputState::default();
        let receipt = type_text(&mut state, &input, "a\nb", false);
        assert!(receipt.is_done());
        let calls = fake.calls();
        assert!(calls.iter().any(|call| matches!(
            call,
            Call::Key {
                event_type,
                character: 0x0A,
                ..
            } if *event_type == KeyEventType::CHAR.get_raw()
        )));
        assert!(!calls.iter().any(|call| matches!(
            call,
            Call::Key {
                virtual_key: 0x0D,
                ..
            }
        )));
    }

    #[test]
    fn press_sends_modifier_key_events_around_a_chord_and_releases_them() {
        let fake = Fake::default();
        let gate = FixedGate::new();
        let input = command_input(&fake, &gate);
        let mut state = InputState::default();
        let receipt = press_key(&mut state, &input, "a", MODIFIER_CONTROL);
        assert!(receipt.is_done());
        let calls = fake.calls();
        assert!(matches!(
            calls.first(),
            Some(Call::Key {
                event_type,
                virtual_key: 0x11,
                ..
            }) if *event_type == KeyEventType::RAWKEYDOWN.get_raw()
        ));
        assert!(calls.iter().any(|call| matches!(
            call,
            Call::Key {
                event_type,
                virtual_key: 0x41,
                modifiers,
                ..
            } if *event_type == KeyEventType::RAWKEYDOWN.get_raw() && *modifiers & MODIFIER_CONTROL != 0
        )));
        assert!(matches!(
            calls.last(),
            Some(Call::Key {
                event_type,
                virtual_key: 0x11,
                ..
            }) if *event_type == KeyEventType::KEYUP.get_raw()
        ));
        assert!(!calls.iter().any(|call| matches!(
            call,
            Call::Key {
                event_type,
                character,
                ..
            } if *event_type == KeyEventType::CHAR.get_raw()
                && *character == u16::from(b'a')
        )));
        assert!(!state.held());
    }

    #[test]
    fn uppercase_ascii_adds_shift_and_a_character_event() {
        let fake = Fake::default();
        let gate = FixedGate::new();
        let input = command_input(&fake, &gate);
        let mut state = InputState::default();
        let receipt = press_key(&mut state, &input, "A", 0);
        assert!(receipt.is_done());
        let calls = fake.calls();
        assert!(calls.iter().any(|call| matches!(
            call,
            Call::Key {
                event_type,
                character,
                modifiers,
                ..
            } if *event_type == KeyEventType::CHAR.get_raw()
                && *character == u16::from(b'A')
                && *modifiers & MODIFIER_SHIFT != 0
        )));
    }

    #[test]
    fn clipboard_shortcuts_are_not_sent_through_native_keys() {
        let fake = Fake::default();
        let gate = FixedGate::new();
        let input = command_input(&fake, &gate);
        let mut state = InputState::default();
        for key in ["c", "x", "v"] {
            let receipt = press_key(&mut state, &input, key, MODIFIER_META);
            assert_eq!(receipt.status, ReceiptStatus::NotExecuted, "{key}");
        }
        assert!(fake.calls().is_empty());
        let meta = match Key::parse("Meta") {
            Ok(key) => key,
            Err(reason) => panic!("{reason}"),
        };
        assert!(key_down(&mut state, &input, meta, 0).is_done());
        let before = fake.calls().len();
        let receipt = press_key(&mut state, &input, "v", 0);
        assert_eq!(receipt.status, ReceiptStatus::NotExecuted);
        assert_eq!(fake.calls().len(), before);
        assert!(press_key(&mut state, &input, "a", MODIFIER_META).is_done());
    }

    #[test]
    fn typing_refuses_a_held_shortcut_modifier() {
        let fake = Fake::default();
        let gate = FixedGate::new();
        let input = command_input(&fake, &gate);
        let mut state = InputState::default();
        let control = match Key::parse("Control") {
            Ok(key) => key,
            Err(reason) => panic!("{reason}"),
        };
        assert!(key_down(&mut state, &input, control, 0).is_done());
        let before = fake.calls().len();
        let receipt = type_text(&mut state, &input, "text", false);
        assert_eq!(receipt.status, ReceiptStatus::NotExecuted);
        assert_eq!(fake.calls().len(), before);
    }

    #[test]
    fn drag_moves_carry_the_held_button() {
        let fake = Fake::default();
        let gate = FixedGate::new();
        let input = command_input(&fake, &gate);
        let mut state = InputState::default();
        let spec = match Drag::new(
            point(10.0, 10.0),
            point(50.0, 50.0),
            2,
            MouseButtonType::LEFT,
            0,
        ) {
            Ok(spec) => spec,
            Err(reason) => panic!("{reason}"),
        };
        assert!(drag(&mut state, &input, spec).is_done());
        let calls = fake.calls();
        let moves: Vec<_> = calls
            .iter()
            .filter_map(|call| match call {
                Call::Move { modifiers, .. } => Some(*modifiers),
                _ => None,
            })
            .collect();
        assert_eq!(moves.len(), 3);
        assert_eq!(moves[0] & BUTTON_LEFT, 0, "the first move holds no button");
        assert!(
            moves[1..]
                .iter()
                .all(|modifiers| *modifiers & BUTTON_LEFT != 0),
            "moves after the press carry the held button"
        );
    }

    #[test]
    fn hover_moves_only_the_page_pointer_and_keeps_held_buttons() {
        let fake = Fake::default();
        let gate = FixedGate::new();
        let input = command_input(&fake, &gate);
        let mut state = InputState::default();
        assert!(pointer_down(
            &mut state,
            &input,
            point(10.0, 10.0),
            MouseButtonType::LEFT,
            0
        )
        .is_done());
        let receipt = hover(
            &state,
            &input,
            Hover {
                point: point(30.0, 40.0),
                modifiers: MODIFIER_SHIFT,
            },
        );
        assert!(receipt.is_done());
        let calls = fake.calls();
        assert!(calls.iter().any(|call| matches!(
            call,
            Call::Move {
                x: 30,
                y: 40,
                modifiers,
            } if *modifiers & BUTTON_LEFT != 0 && *modifiers & MODIFIER_SHIFT != 0
        )));
    }

    #[test]
    fn key_allowlist_rejects_os_media_and_unicode_names() {
        for name in ["MediaPlayPause", "BrowserBack", "VolumeUp", "NotAKey", "€"] {
            assert!(Key::parse(name).is_err(), "{name} should be rejected");
        }
        for name in [
            "Enter",
            "Tab",
            "Backspace",
            "Delete",
            "Escape",
            "ArrowLeft",
            "ArrowUp",
            "Home",
            "End",
            "PageUp",
            "PageDown",
            "Space",
            "F1",
            "F12",
            "F24",
            "a",
            "A",
            "!",
            " ",
        ] {
            assert!(Key::parse(name).is_ok(), "{name} should be accepted");
        }
    }

    #[test]
    fn held_modifier_and_button_are_released_on_document_loss() {
        let fake = Fake::default();
        let gate = FixedGate::new();
        let input = command_input(&fake, &gate);
        let mut state = InputState::default();
        let shift = match Key::parse("Shift") {
            Ok(key) => key,
            Err(reason) => panic!("{reason}"),
        };
        assert!(key_down(&mut state, &input, shift, 0).is_done());
        assert!(pointer_down(
            &mut state,
            &input,
            point(10.0, 10.0),
            MouseButtonType::LEFT,
            0
        )
        .is_done());
        let report = state.document_lost(&fake);
        assert!(report.capture_lost);
        assert_eq!(report.keys, 1);
        assert!(!state.held());
        let calls = fake.calls();
        assert!(calls.contains(&Call::CaptureLost));
        assert!(!calls
            .iter()
            .any(|call| matches!(call, Call::Click { up: true, .. })));
    }

    #[test]
    fn click_carries_a_held_modifier_and_pointer_up_clears_the_button() {
        let fake = Fake::default();
        let gate = FixedGate::new();
        let input = command_input(&fake, &gate);
        let mut state = InputState::default();
        let shift = match Key::parse("Shift") {
            Ok(key) => key,
            Err(reason) => panic!("{reason}"),
        };
        assert!(key_down(&mut state, &input, shift, 0).is_done());
        assert!(pointer_down(
            &mut state,
            &input,
            point(20.0, 20.0),
            MouseButtonType::RIGHT,
            0
        )
        .is_done());
        assert!(state.held());
        assert!(pointer_up(
            &mut state,
            &input,
            point(20.0, 20.0),
            MouseButtonType::RIGHT,
            0
        )
        .is_done());
        assert_eq!(state.buttons & BUTTON_RIGHT, 0);
        let calls = fake.calls();
        assert!(calls.iter().any(|call| matches!(
            call,
            Call::Click {
                modifiers,
                button: MouseButtonType::RIGHT,
                up: false,
                ..
            } if *modifiers & MODIFIER_SHIFT != 0 && *modifiers & BUTTON_RIGHT != 0
        )));
    }

    #[test]
    fn wheel_is_finite_bounded_and_uses_page_pixels() {
        let fake = Fake::default();
        let gate = FixedGate::new();
        let input = command_input(&fake, &gate);
        let state = InputState::default();
        assert!(Wheel::new(point(10.0, 20.0), f64::NAN, 1.0, 0).is_err());
        assert!(Wheel::new(point(10.0, 20.0), 4000.0, 1.0, 0).is_err());
        assert!(Wheel::new(point(10.0, 20.0), 0.0, 0.0, 0).is_err());
        let spec = match Wheel::new(point(10.4, 20.6), -12.4, 30.6, MODIFIER_SHIFT) {
            Ok(spec) => spec,
            Err(reason) => panic!("{reason}"),
        };
        let receipt = wheel(&state, &input, spec);
        assert!(receipt.is_done());
        assert_eq!(
            fake.calls().first(),
            Some(&Call::Wheel {
                x: 10,
                y: 21,
                delta_x: -12,
                delta_y: 31
            })
        );
        let calls = fake.calls();
        assert!(calls.iter().any(|call| matches!(
            call,
            Call::Wheel {
                delta_x: -12,
                delta_y: 31,
                ..
            }
        )));
    }

    #[test]
    fn drag_moves_in_steps_and_releases_at_the_target() {
        let fake = Fake::default();
        let gate = FixedGate::new();
        let input = command_input(&fake, &gate);
        let mut state = InputState::default();
        let spec = match Drag::new(
            point(10.0, 10.0),
            point(100.0, 100.0),
            2,
            MouseButtonType::LEFT,
            0,
        ) {
            Ok(spec) => spec,
            Err(reason) => panic!("{reason}"),
        };
        let receipt = drag(&mut state, &input, spec);
        assert!(receipt.is_done());
        assert!(!state.held());
        let calls = fake.calls();
        let moves: Vec<_> = calls
            .iter()
            .filter(|call| matches!(call, Call::Move { .. }))
            .collect();
        assert_eq!(moves.len(), 3); // source, midpoint, target
        assert!(matches!(
            calls.last(),
            Some(Call::Click {
                x: 100,
                y: 100,
                up: true,
                ..
            })
        ));
    }

    #[test]
    fn a_cancelled_drag_releases_the_held_button() {
        let fake = Fake::default();
        let gate = CancelGate {
            checks: Cell::new(0),
            cancel_after: 3,
        };
        let input = command_input(&fake, &gate);
        let mut state = InputState::default();
        let spec = match Drag::new(
            point(10.0, 10.0),
            point(100.0, 100.0),
            5,
            MouseButtonType::LEFT,
            0,
        ) {
            Ok(spec) => spec,
            Err(reason) => panic!("{reason}"),
        };
        let receipt = drag(&mut state, &input, spec);
        assert_eq!(receipt.status, ReceiptStatus::Partial);
        assert!(!state.held());
        let calls = fake.calls();
        assert!(calls.iter().any(|call| matches!(
            call,
            Call::Click {
                up: true,
                button: MouseButtonType::LEFT,
                ..
            }
        )));
    }

    #[test]
    fn undo_select_all_and_redo_are_native_edit_commands() {
        let fake = Fake::default();
        let gate = FixedGate::new();
        let input = command_input(&fake, &gate);
        assert!(undo(&input).is_done());
        assert!(select_all(&input).is_done());
        assert!(redo(&input).is_done());
        assert_eq!(
            fake.calls(),
            vec![
                Call::Edit(EDIT_UNDO),
                Call::Edit(EDIT_SELECT_ALL),
                Call::Edit(EDIT_REDO)
            ]
        );
    }

    #[test]
    fn modifier_and_button_parsing_is_narrow() {
        assert_eq!(modifier("shift"), Ok(MODIFIER_SHIFT));
        assert_eq!(modifier("cmd"), Ok(MODIFIER_META));
        assert!(modifier("hyper").is_err());
        assert_eq!(button("left"), Ok(MouseButtonType::LEFT));
        assert!(button("back").is_err());
        assert_eq!(
            modifiers(["alt", "Shift"]),
            Ok(MODIFIER_ALT | MODIFIER_SHIFT)
        );
    }

    #[test]
    fn backing_pixels_are_converted_to_css_once() {
        let css = match CssPoint::from_backing(200.0, 100.0, 2.0) {
            Ok(point) => point,
            Err(reason) => panic!("{reason}"),
        };
        assert_eq!(css, point(100.0, 50.0));
        assert!(CssPoint::from_backing(1.0, 1.0, 0.0).is_err());
    }
}

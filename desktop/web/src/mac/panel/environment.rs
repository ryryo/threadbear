//! A page's emulated environment: viewport, pixels per CSS pixel, touch, zoom,
//! media preferences and simulated location/offline state.
//!
//! This is the per-page half of the Browser environment work. It owns the
//! typed policy and the small adapter that turns that policy into CEF's typed
//! zoom call and DevTools' emulation commands. It deliberately has no global
//! state: one `Environment` belongs to one page, and one page only, so a
//! location, an offline switch, a viewport or a media preference can never
//! leak to another tab, another profile or a new page. There is no mutable
//! device or profile default here.
//!
//! Capture and layout are tied together by a generation:
//!
//! - the app takes a `CaptureGuard` before it captures the page;
//! - while a guard is live, `apply` defers changes instead of changing the
//!   page under the capture, and `begin_capture` refuses while a change is
//!   still landing;
//! - a guard is valid only while the generation it saw is current, so a
//!   change that landed after the picture was taken rejects that picture;
//! - `end_capture` says whether the guard is valid and whether a deferred
//!   setting is waiting, and `settle` applies it once the last capture ends.
//!
//! Page zoom is CEF's native browser zoom, but it is offered as a page-local
//! operation only when the tab owns its CEF storage partition. In CEF
//! `e603d97`, `BrowserHost::set_zoom_level` delegates to Chromium's
//! `ZoomController`. Chromium `156.0.8078.100` applies the default mode to
//! the storage partition's `HostZoomMap`, so every same-origin tab in that
//! partition would change; only `ZOOM_MODE_ISOLATED` is per tab, and CEF's
//! public API does not expose `SetZoomMode`. `set_page_zoom` therefore
//! refuses a shared partition before touching the host. An isolated Browser
//! tab has its own in-memory CEF context and storage partition, so native
//! zoom there changes only that tab. `set_zoom_settled` remains the existing
//! host-level primitive for the review-canvas path and its tests
//! (`PanelPage::set_zoom_factor` keeps its own field); it is not a Browser
//! page-local path.
//!
//! Ported from, and checked against, these fixed MIT sources:
//!
//! - T3 Code at `46c0db9b2753a4b3501c039be16ff0bac8d86000`:
//!   `apps/web/src/browser/browserViewportLayout.ts` (fit, hidden size, rail
//!   resize) and `apps/server/src/preview/ServerBrowser.ts` (the page's one
//!   layout, zoom re-applied after a resize, capture vs. a viewport change).
//!   Copyright (c) 2026 T3 Tools Inc.; the notice is
//!   `docs/third-party/t3-code-MIT.txt`.
//! - Orca at `1d0435cbba5ac4665fe71b2db2e3486fb2920005`:
//!   `src/cli/browser/browser-env.ts`, `src/shared/browser/guest-lifecycle/
//!   browser-viewport-presets.ts`, and `src/main/browser/cdp/screencast/
//!   browser-screencast-device-metrics.ts`,
//!   `browser-screencast-emulated-viewport.ts` and
//!   `browser-screencast-viewport-fit.ts`. Copyright (c) 2026 Lovecast Inc.
//!   Its MIT notice is reproduced at the end of this file.
//!
//! Not exposed here, on purpose: a raw DevTools method call, user-agent or
//! profile identity changes, extension installation, and OS permission
//! prompts. Those stay behind the app's explicit capability and condition
//! checks, never an arbitrary agent action. This module only names the
//! emulation commands the Browser itself needs.

#![allow(
    dead_code,
    reason = "the Browser panel's command wiring and real CEF checks use this typed surface; the inline unit tests exercise it until those commands land"
)]

use cef::{ImplBrowser, ImplBrowserHost};
use futures::channel::oneshot;
use serde_json::{json, Value as Json};
use std::cell::RefCell;
use std::fmt;

/// T3 Code's smallest viewport dimension, shared with its viewport schema.
pub const MIN_DIMENSION: u32 = 240;
/// T3 Code's largest viewport dimension.
pub const MAX_DIMENSION: u32 = 3840;
/// T3 Code's largest viewport area (3840 x 2160).
pub const MAX_AREA: u64 = MAX_DIMENSION as u64 * 2160;
const MAX_AREA_F64: f64 = MAX_AREA as f64;
/// Touch points a mobile viewport advertises. CDP's own default is one.
pub const TOUCH_POINTS: u32 = 5;
/// CEF's zoom range is wider, but an app pane has no use past these.
pub const MIN_ZOOM: f64 = 0.1;
pub const MAX_ZOOM: f64 = 10.0;
/// The device pixel ratios Chrome's device mode offers, at the extremes.
pub const MIN_DPR: f64 = 0.1;
pub const MAX_DPR: f64 = 10.0;

/// Who else can see the CEF storage partition whose zoom a page would change.
///
/// CEF's public zoom call has no per-tab mode. Chromium keeps the default
/// zoom map per storage partition, so a shared Browser context or a named
/// profile another tab can join would change all same-origin tabs. Only a
/// temporary (isolated) Browser context belongs to one tab, and only there
/// is the native call page-local.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PageZoomScope {
    /// This tab's own in-memory CEF storage partition. No other tab uses it.
    PerPage,
    /// A partition another live tab can share. Native zoom is refused.
    Shared,
}

/// A CSS viewport, its device pixel ratio and whether it takes touch.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Viewport {
    pub width: u32,
    pub height: u32,
    pub device_scale_factor: f64,
    pub mobile: bool,
    /// Touch can be on without a mobile layout, as Chrome's device mode allows.
    pub touch: bool,
}

impl Viewport {
    /// A desktop viewport at a ratio of one.
    pub fn new(width: u32, height: u32) -> Self {
        Self {
            width,
            height,
            device_scale_factor: 1.0,
            mobile: false,
            touch: false,
        }
    }

    /// A viewport for a phone or tablet preset.
    pub fn device(width: u32, height: u32, device_scale_factor: f64, mobile: bool) -> Self {
        Self {
            width,
            height,
            device_scale_factor,
            mobile,
            touch: mobile,
        }
    }

    pub fn validate(&self) -> Result<(), Error> {
        if !(MIN_DIMENSION..=MAX_DIMENSION).contains(&self.width) {
            return Err(Error::InvalidViewport(
                "the width must be between 240 and 3840 CSS pixels",
            ));
        }
        if !(MIN_DIMENSION..=MAX_DIMENSION).contains(&self.height) {
            return Err(Error::InvalidViewport(
                "the height must be between 240 and 3840 CSS pixels",
            ));
        }
        if u64::from(self.width) * u64::from(self.height) > MAX_AREA {
            return Err(Error::InvalidViewport(
                "the viewport area must not exceed 3840 by 2160 pixels",
            ));
        }
        if !(self.device_scale_factor.is_finite()
            && (MIN_DPR..=MAX_DPR).contains(&self.device_scale_factor))
        {
            return Err(Error::InvalidViewport(
                "the device pixel ratio must be a finite number from 0.1 to 10",
            ));
        }
        Ok(())
    }

    /// CDP's touch emulation wants this true whenever either mode asks for it.
    pub fn touch_enabled(self) -> bool {
        self.touch || self.mobile
    }

    pub fn touch_points(self) -> u32 {
        if self.touch_enabled() {
            TOUCH_POINTS
        } else {
            1
        }
    }
}

/// A viewport's layout size, separate from its pixel ratio.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ViewportSize {
    pub width: u32,
    pub height: u32,
}

impl ViewportSize {
    pub fn new(width: u32, height: u32) -> Self {
        Self { width, height }
    }
}

/// A known present mode, with the sizes and ratios Orca's Chrome DevTools
/// preset table uses. They are immutable values, not saved defaults.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Preset {
    MobileS,
    MobileM,
    MobileL,
    Tablet,
    Laptop,
    LaptopL,
    Desktop,
}

impl Preset {
    pub const ALL: [Preset; 7] = [
        Preset::MobileS,
        Preset::MobileM,
        Preset::MobileL,
        Preset::Tablet,
        Preset::Laptop,
        Preset::LaptopL,
        Preset::Desktop,
    ];

    pub fn label(self) -> &'static str {
        match self {
            Preset::MobileS => "Mobile S",
            Preset::MobileM => "Mobile M",
            Preset::MobileL => "Mobile L",
            Preset::Tablet => "Tablet",
            Preset::Laptop => "Laptop",
            Preset::LaptopL => "Laptop L",
            Preset::Desktop => "Desktop",
        }
    }

    pub fn viewport(self) -> Viewport {
        match self {
            Preset::MobileS => Viewport::device(320, 568, 2.0, true),
            Preset::MobileM => Viewport::device(375, 667, 2.0, true),
            Preset::MobileL => Viewport::device(425, 812, 2.0, true),
            Preset::Tablet => Viewport::device(768, 1024, 2.0, true),
            Preset::Laptop => Viewport::device(1024, 768, 1.0, false),
            Preset::LaptopL => Viewport::device(1440, 900, 1.0, false),
            Preset::Desktop => Viewport::device(1920, 1080, 1.0, false),
        }
    }
}

/// `prefers-color-scheme`. `None` in `Media` is the page's own/system value.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ColorScheme {
    Light,
    Dark,
}

impl ColorScheme {
    fn value(self) -> &'static str {
        match self {
            ColorScheme::Light => "light",
            ColorScheme::Dark => "dark",
        }
    }
}

/// `prefers-reduced-motion`. `None` in `Media` is the page's own/system value.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReducedMotion {
    Reduce,
    NoPreference,
}

impl ReducedMotion {
    fn value(self) -> &'static str {
        match self {
            ReducedMotion::Reduce => "reduce",
            ReducedMotion::NoPreference => "no-preference",
        }
    }
}

/// The page's media emulation. Both fields are explicit overrides; `None`
/// clears that feature back to what the page and system would use.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Media {
    pub color_scheme: Option<ColorScheme>,
    pub reduced_motion: Option<ReducedMotion>,
}

impl Media {
    fn features(self) -> Vec<Json> {
        vec![
            json!({
                "name": "prefers-color-scheme",
                "value": self.color_scheme.map(ColorScheme::value).unwrap_or(""),
            }),
            json!({
                "name": "prefers-reduced-motion",
                "value": self.reduced_motion.map(ReducedMotion::value).unwrap_or(""),
            }),
        ]
    }
}

/// A simulated location for this page's own DevTools target.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Geolocation {
    pub latitude: f64,
    pub longitude: f64,
    pub accuracy: f64,
}

impl Geolocation {
    pub fn new(latitude: f64, longitude: f64) -> Self {
        Self {
            latitude,
            longitude,
            accuracy: 1.0,
        }
    }

    pub fn with_accuracy(latitude: f64, longitude: f64, accuracy: f64) -> Self {
        Self {
            latitude,
            longitude,
            accuracy,
        }
    }

    fn validate(&self) -> Result<(), Error> {
        if !(self.latitude.is_finite() && (-90.0..=90.0).contains(&self.latitude)) {
            return Err(Error::InvalidLocation(
                "the latitude must be a finite number from -90 to 90",
            ));
        }
        if !(self.longitude.is_finite() && (-180.0..=180.0).contains(&self.longitude)) {
            return Err(Error::InvalidLocation(
                "the longitude must be a finite number from -180 to 180",
            ));
        }
        if !(self.accuracy.is_finite() && self.accuracy > 0.0) {
            return Err(Error::InvalidLocation(
                "the accuracy must be a positive finite number of metres",
            ));
        }
        Ok(())
    }
}

/// Everything one page's environment can hold. The default is the page's
/// own, native environment: no viewport override, no zoom override, no media,
/// no location and online. It is a value, never a profile or app default.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Settings {
    /// `None` is the page's own layout (the pane's whole viewport).
    pub viewport: Option<Viewport>,
    /// Native Browser zoom as a CSS factor, or `None` for the page's own
    /// zoom. Only `set_page_zoom` owns this for a Browser page. The existing
    /// `PanelPage::set_zoom_factor` path still uses its own host-level field
    /// while this is `None`; it is not a page-local Browser zoom.
    pub zoom: Option<f64>,
    pub media: Media,
    pub geolocation: Option<Geolocation>,
    pub offline: bool,
}

impl Settings {
    pub fn validate(&self) -> Result<(), Error> {
        if let Some(viewport) = self.viewport {
            viewport.validate()?;
        }
        if let Some(zoom) = self.zoom {
            if !(zoom.is_finite() && (MIN_ZOOM..=MAX_ZOOM).contains(&zoom)) {
                return Err(Error::InvalidZoom(zoom));
            }
        }
        if let Some(geolocation) = self.geolocation {
            geolocation.validate()?;
        }
        Ok(())
    }
}

/// One emulation step, named by its effect rather than by a raw CDP method.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Command {
    /// Set the CSS viewport and ratio; `None` clears the override.
    DeviceMetrics(Option<Viewport>),
    Touch {
        enabled: bool,
        max_points: u32,
    },
    /// CEF's `BrowserHost::set_zoom_level`, given the CSS factor here.
    Zoom(f64),
    Media(Media),
    Geolocation(Option<Geolocation>),
    Offline(bool),
}

impl Command {
    /// The name an error can show. DevTools methods are kept here, not taken
    /// from a caller, so an agent cannot turn this into a passthrough.
    pub fn method(self) -> &'static str {
        match self {
            Command::DeviceMetrics(Some(_)) => "Emulation.setDeviceMetricsOverride",
            Command::DeviceMetrics(None) => "Emulation.clearDeviceMetricsOverride",
            Command::Touch { .. } => "Emulation.setTouchEmulationEnabled",
            Command::Zoom(_) => "BrowserHost.setZoomLevel",
            Command::Media(_) => "Emulation.setEmulatedMedia",
            Command::Geolocation(Some(_)) => "Emulation.setGeolocationOverride",
            Command::Geolocation(None) => "Emulation.setGeolocationOverride",
            Command::Offline(_) => "Network.emulateNetworkConditions",
        }
    }

    fn devtools(self) -> Option<(&'static str, Json)> {
        match self {
            Command::DeviceMetrics(Some(viewport)) => Some((
                "Emulation.setDeviceMetricsOverride",
                json!({
                    "width": viewport.width,
                    "height": viewport.height,
                    "deviceScaleFactor": viewport.device_scale_factor,
                    "mobile": viewport.mobile,
                }),
            )),
            Command::DeviceMetrics(None) => {
                Some(("Emulation.clearDeviceMetricsOverride", json!({})))
            }
            Command::Touch {
                enabled,
                max_points,
            } => Some((
                "Emulation.setTouchEmulationEnabled",
                json!({ "enabled": enabled, "maxTouchPoints": max_points }),
            )),
            Command::Media(media) => Some((
                "Emulation.setEmulatedMedia",
                json!({ "features": media.features() }),
            )),
            Command::Geolocation(Some(geolocation)) => Some((
                "Emulation.setGeolocationOverride",
                json!({
                    "latitude": geolocation.latitude,
                    "longitude": geolocation.longitude,
                    "accuracy": geolocation.accuracy,
                }),
            )),
            // CDP clears the override with an empty parameter object.
            Command::Geolocation(None) => Some(("Emulation.setGeolocationOverride", json!({}))),
            Command::Offline(offline) => Some((
                "Network.emulateNetworkConditions",
                json!({
                    "offline": offline,
                    "latency": 0,
                    "downloadThroughput": -1,
                    "uploadThroughput": -1,
                }),
            )),
            Command::Zoom(_) => None,
        }
    }

    async fn run(self, host: &impl Host) -> Result<(), String> {
        if let Command::Zoom(factor) = self {
            let level = zoom_level(factor)?;
            host.set_zoom_level(level);
            return Ok(());
        }
        let method = self.method();
        host.command(self)
            .await
            .map_err(|_| format!("{method} did not answer"))?
            .map(|_| ())
            .map_err(|why| format!("{method}: {why}"))
    }
}

fn zoom_level(factor: f64) -> Result<f64, String> {
    crate::preview_rules::zoom_level(factor)
        .ok_or_else(|| format!("{factor} is not a usable zoom factor"))
}

/// The number a page's layout is on. It changes when an environment change
/// lands (or a failed change leaves the page's state unknown), and a capture
/// is valid only against the generation it started with.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord)]
pub struct Generation(u64);

impl Generation {
    pub fn value(self) -> u64 {
        self.0
    }

    fn next(self) -> Self {
        Self(self.0.saturating_add(1))
    }
}

/// What `apply` did.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    /// The requested settings were already in place.
    Unchanged,
    /// They landed; the page's generation is now this.
    Applied { generation: Generation },
    /// A capture holds the page, so the settings wait. `end_capture` says
    /// when the last capture is done; `settle` then applies them.
    Deferred {
        generation: Generation,
        captures: usize,
    },
}

/// What an explicit, synchronous zoom call did.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum ZoomOutcome {
    /// The page was already at the requested level; nothing was sent.
    Unchanged {
        generation: Generation,
        level: f64,
    },
    Settled {
        generation: Generation,
        level: f64,
    },
    Deferred {
        generation: Generation,
    },
}

/// A capture's claim on the page. It records the generation and viewport it
/// saw, so its picture can be checked against the page it actually captured.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct CaptureGuard {
    id: u64,
    generation: Generation,
    viewport: Option<Viewport>,
    /// The host layout the capture began at, when the app supplied it.
    layout: Option<Layout>,
}

impl CaptureGuard {
    pub fn generation(self) -> Generation {
        self.generation
    }

    pub fn viewport(self) -> Option<Viewport> {
        self.viewport
    }

    /// The host layout recorded when this capture began, if any.
    pub fn layout(self) -> Option<Layout> {
        self.layout
    }

    /// The screenshot clip for this capture, in the page's CSS coordinates.
    pub fn clip(self) -> Option<Clip> {
        screenshot_clip(self.viewport)
    }

    /// Whether a picture of `image_size` is the viewport this guard saw.
    pub fn accepts(self, image_size: (u32, u32), max: (u32, u32)) -> bool {
        image_matches_viewport(image_size, self.viewport, max)
    }
}

/// What ending a capture says.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct CaptureDone {
    /// False if an environment change landed after this guard began.
    pub valid: bool,
    /// The generation after the capture ended.
    pub generation: Generation,
    /// True when a setting was deferred and `settle` has work to do.
    pub pending: bool,
    /// The host layout at the end of the capture, if one was recorded.
    pub layout: Option<Layout>,
}

/// One page's environment and its capture gate. It is not `Send` and is meant
/// to live beside the page it describes (one per tab), on the main thread.
pub struct Environment {
    state: RefCell<State>,
}

struct State {
    /// The last settings that landed, or the requested ones while `known` is
    /// false after a failure.
    desired: Settings,
    /// False after a failed command: the page may be partly changed, so the
    /// next apply sends every override rather than a diff.
    known: bool,
    /// True once this environment has set a zoom, so a clear or resync puts
    /// it back even when `desired.zoom` is now `None`.
    zoom_owned: bool,
    generation: Generation,
    /// A setting deferred while a capture held the page.
    pending: Option<Settings>,
    captures: Vec<u64>,
    next_capture: u64,
    /// True while an async command is landing, so a capture cannot start in
    /// the middle of a viewport change.
    mutating: bool,
    /// The last pane layout the app reported, so a capture can compare the
    /// host it leaves with the host it saw.
    layout: Option<Layout>,
}

impl Default for Environment {
    fn default() -> Self {
        Self::new()
    }
}

/// Resets an in-flight apply if its future is dropped by a timeout or a
/// cancelled request. Without this, a dropped future would leave the page
/// permanently "mutating" and a capture could never begin again.
struct Applying<'a> {
    environment: &'a Environment,
    completed: bool,
}

impl Drop for Applying<'_> {
    fn drop(&mut self) {
        if self.completed {
            return;
        }
        let mut state = self.environment.state.borrow_mut();
        if state.mutating {
            state.mutating = false;
            state.known = false;
            state.pending = None;
            state.generation = state.generation.next();
        }
    }
}

impl Environment {
    pub fn new() -> Self {
        Self {
            state: RefCell::new(State {
                desired: Settings::default(),
                known: true,
                zoom_owned: false,
                generation: Generation::default(),
                pending: None,
                captures: Vec::new(),
                next_capture: 1,
                mutating: false,
                layout: None,
            }),
        }
    }

    pub fn settings(&self) -> Settings {
        self.state.borrow().desired.clone()
    }

    pub fn generation(&self) -> Generation {
        self.state.borrow().generation
    }

    /// False after a failed change until a later apply or resync succeeds.
    pub fn is_settled(&self) -> bool {
        self.state.borrow().known
    }

    pub fn capture_count(&self) -> usize {
        self.state.borrow().captures.len()
    }

    pub fn pending(&self) -> Option<Settings> {
        self.state.borrow().pending.clone()
    }

    /// Applies `next` unless a capture holds the page, in which case it waits.
    ///
    /// A command failure leaves the environment unsettled, not silently
    /// "applied": the next apply resends every override, and a capture is
    /// refused until that succeeds.
    pub async fn apply(&self, host: &impl Host, next: Settings) -> Result<Outcome, Error> {
        next.validate()?;
        let (plan, generation, capturing) = {
            let state = self.state.borrow();
            if state.mutating {
                return Err(Error::Busy("a page environment change is already landing"));
            }
            (
                state.plan_for(&next),
                state.generation,
                state.captures.len(),
            )
        };
        if plan.is_empty() {
            let mut state = self.state.borrow_mut();
            state.zoom_owned = state.zoom_owned || next.zoom.is_some();
            state.desired = next;
            if capturing == 0 {
                state.pending = None;
            }
            return Ok(Outcome::Unchanged);
        }
        if capturing > 0 {
            let mut state = self.state.borrow_mut();
            state.pending = Some(next);
            return Ok(Outcome::Deferred {
                generation,
                captures: capturing,
            });
        }
        self.state.borrow_mut().mutating = true;
        let mut applying = Applying {
            environment: self,
            completed: false,
        };
        for command in plan {
            if let Err(why) = command.run(host).await {
                let generation = {
                    let mut state = self.state.borrow_mut();
                    state.mutating = false;
                    state.known = false;
                    state.pending = None;
                    state.generation = state.generation.next();
                    state.generation
                };
                applying.completed = true;
                return Err(Error::Apply {
                    command,
                    why,
                    generation,
                });
            }
        }
        let generation = {
            let mut state = self.state.borrow_mut();
            state.mutating = false;
            state.zoom_owned = next.zoom.is_some();
            state.desired = next;
            state.known = true;
            state.pending = None;
            state.generation = state.generation.next();
            state.generation
        };
        applying.completed = true;
        Ok(Outcome::Applied { generation })
    }

    /// Re-sends every override after a load or a navigation, where Chromium
    /// may have dropped device metrics. This is also the recovery path after
    /// a failed apply.
    pub async fn resync(&self, host: &impl Host) -> Result<Outcome, Error> {
        {
            let mut state = self.state.borrow_mut();
            if state.mutating {
                return Err(Error::Busy("a page environment change is already landing"));
            }
            state.known = false;
        }
        let desired = self.pending().unwrap_or_else(|| self.settings());
        self.apply(host, desired).await
    }

    /// Sets native Browser page zoom for one tab, but only when `scope` says
    /// the tab owns the CEF storage partition. A shared partition is refused
    /// before the host is called, so another same-origin tab is untouched.
    ///
    /// A fixed viewport or preset is refused: it already owns the page's CSS
    /// size, and combining the two makes pointer, annotation and screenshot
    /// coordinates ambiguous. Reset the viewport first.
    ///
    /// A capture holding the page refuses the change before the host call.
    /// The factor is compared with CEF's actual level afterwards; an accepted
    /// call that did not take reports `ZoomUnconfirmed`.
    pub fn set_page_zoom(
        &self,
        host: &impl Host,
        factor: f64,
        scope: PageZoomScope,
    ) -> Result<ZoomOutcome, Error> {
        if !(factor.is_finite() && (MIN_ZOOM..=MAX_ZOOM).contains(&factor)) {
            return Err(Error::InvalidZoom(factor));
        }
        // CEF treats level 0.0 as "restore the configured default", so a
        // factor of 1.0 is the same operation as reset_zoom, not a way to
        // force level 0.0 on a page with a different default.
        if (factor - 1.0).abs() <= f64::EPSILON {
            return self.reset_page_zoom(host, scope);
        }
        if scope != PageZoomScope::PerPage {
            return Err(Error::ZoomNeedsOwnContext);
        }
        let fixed_viewport = {
            let state = self.state.borrow();
            state.desired.viewport.is_some()
                || state
                    .pending
                    .as_ref()
                    .is_some_and(|pending| pending.viewport.is_some())
        };
        if fixed_viewport {
            return Err(Error::ZoomWithFixedViewport);
        }
        self.set_page_zoom_level(host, Some(factor))
    }

    /// Returns an owned page zoom to the page's default zoom level, which is
    /// 100% unless a default zoom is configured.
    ///
    /// A reset on a per-page tab already at its default is a no-op. Shared
    /// and named contexts are still refused first, because a reset is a zoom
    /// command and the app cannot promise the partition has no other tab.
    pub fn reset_page_zoom(
        &self,
        host: &impl Host,
        scope: PageZoomScope,
    ) -> Result<ZoomOutcome, Error> {
        if scope != PageZoomScope::PerPage {
            return Err(Error::ZoomNeedsOwnContext);
        }
        self.set_page_zoom_level(host, None)
    }

    fn set_page_zoom_level(
        &self,
        host: &impl Host,
        factor: Option<f64>,
    ) -> Result<ZoomOutcome, Error> {
        let (captures, waiting, already) = {
            let state = self.state.borrow();
            if state.mutating {
                return Err(Error::Busy("a page environment change is already landing"));
            }
            if !state.known {
                return Err(Error::Busy(
                    "the page environment is unsettled after a failed change",
                ));
            }
            let pending_zoom = state.pending.as_ref().map(|pending| pending.zoom);
            let already = state.desired.zoom == factor
                && pending_zoom.unwrap_or(state.desired.zoom) == factor
                && (factor.is_some() || !state.zoom_owned);
            (state.captures.len(), state.pending.is_some(), already)
        };
        if captures > 0 {
            return Err(Error::Busy("a capture is using this page"));
        }
        if waiting {
            return Err(Error::Busy(
                "a page environment change is waiting to settle",
            ));
        }
        let expected = match factor {
            Some(factor) => zoom_level(factor).map_err(|_| Error::InvalidZoom(factor))?,
            None => host
                .default_zoom_level()
                .ok_or(Error::Busy("the page does not expose a default zoom level"))?,
        };
        if already {
            if let Some(actual) = host
                .zoom_level()
                .filter(|actual| (*actual - expected).abs() <= 1e-6)
            {
                return Ok(ZoomOutcome::Unchanged {
                    generation: self.generation(),
                    level: actual,
                });
            }
        }
        host.set_zoom_level(if factor.is_some() { expected } else { 0.0 });
        let actual = host.zoom_level();
        if !actual.is_some_and(|actual| (actual - expected).abs() <= 1e-6) {
            let generation = {
                let mut state = self.state.borrow_mut();
                state.known = false;
                // Keep zoom ownership so a resync sends a level even when the
                // attempted change was a reset from an unowned page.
                state.zoom_owned = true;
                state.pending = None;
                state.generation = state.generation.next();
                state.generation
            };
            return Err(Error::ZoomUnconfirmed {
                expected,
                actual,
                generation,
            });
        }
        let generation = {
            let mut state = self.state.borrow_mut();
            state.desired.zoom = factor;
            state.zoom_owned = factor.is_some();
            state.known = true;
            state.pending = None;
            state.generation = state.generation.next();
            state.generation
        };
        Ok(ZoomOutcome::Settled {
            generation,
            level: actual.unwrap_or(expected),
        })
    }

    /// The existing host-level zoom primitive kept for the review-canvas
    /// path and its tests. `PanelPage::set_zoom_factor` keeps its own field.
    ///
    /// This is **not** a page-local Browser zoom: on a shared CEF context it
    /// changes every same-origin tab. Browser commands use `set_page_zoom`
    /// instead. While a capture holds the page this defers the zoom, rather
    /// than changing the page under the capture.
    pub(crate) fn set_zoom_settled(
        &self,
        host: &impl Host,
        factor: f64,
    ) -> Result<ZoomOutcome, Error> {
        if !(factor.is_finite() && (MIN_ZOOM..=MAX_ZOOM).contains(&factor)) {
            return Err(Error::InvalidZoom(factor));
        }
        let level = zoom_level(factor).map_err(|_| Error::InvalidZoom(factor))?;
        let deferred = {
            let state = self.state.borrow();
            if state.mutating {
                return Err(Error::Busy("a page environment change is already landing"));
            }
            !state.captures.is_empty() || state.pending.is_some()
        };
        if deferred {
            let mut state = self.state.borrow_mut();
            let mut next = state
                .pending
                .clone()
                .unwrap_or_else(|| state.desired.clone());
            next.zoom = Some(factor);
            state.pending = Some(next);
            return Ok(ZoomOutcome::Deferred {
                generation: state.generation,
            });
        }
        host.set_zoom_level(level);
        let generation = {
            let mut state = self.state.borrow_mut();
            state.desired.zoom = Some(factor);
            state.zoom_owned = true;
            state.pending = None;
            state.generation = state.generation.next();
            state.generation
        };
        Ok(ZoomOutcome::Settled { generation, level })
    }

    /// Claims the page for a capture. A change that is still landing, or an
    /// environment that is unsettled, is refused rather than captured wrong.
    pub fn begin_capture(&self) -> Result<CaptureGuard, Error> {
        let layout = self.state.borrow().layout;
        self.begin_capture_with_layout(layout)
    }

    /// Claims the page with the host layout the caller is capturing. The
    /// layout is kept on the guard and stored on the environment, so a pane
    /// resize is detected at `end_capture` even if the caller forgets a
    /// separate notification.
    pub fn begin_capture_at(&self, layout: Layout) -> Result<CaptureGuard, Error> {
        self.begin_capture_with_layout(Some(layout))
    }

    fn begin_capture_with_layout(&self, layout: Option<Layout>) -> Result<CaptureGuard, Error> {
        let mut state = self.state.borrow_mut();
        if state.mutating {
            return Err(Error::Busy("a page environment change is still landing"));
        }
        if !state.known {
            return Err(Error::Busy(
                "the page environment is unsettled after a failed change",
            ));
        }
        if state.pending.is_some() {
            return Err(Error::Busy(
                "the page has a deferred environment change; settle it first",
            ));
        }
        if layout.is_some() {
            state.layout = layout;
        }
        let id = state.next_capture;
        state.next_capture = state.next_capture.saturating_add(1);
        state.captures.push(id);
        Ok(CaptureGuard {
            id,
            generation: state.generation,
            viewport: state.desired.viewport,
            layout,
        })
    }

    /// Releases a guard. `valid` compares the generation now with the one the
    /// guard saw, and the stored host layout with the layout recorded at the
    /// start: an environment change or a pane resize in between makes the
    /// picture stale. The guard may be ended once.
    pub fn end_capture(&self, guard: CaptureGuard) -> Result<CaptureDone, Error> {
        self.end_capture_at(guard, None)
    }

    /// Releases a guard and compares the current host layout explicitly. Pass
    /// the actual pane layout at the end of the capture; this catches a resize
    /// that happened while the picture was being taken even if nothing called
    /// `note_layout`.
    pub fn end_capture_at(
        &self,
        guard: CaptureGuard,
        layout: Option<Layout>,
    ) -> Result<CaptureDone, Error> {
        let mut state = self.state.borrow_mut();
        let Some(index) = state.captures.iter().position(|id| *id == guard.id) else {
            return Err(Error::UnknownCapture(guard.id));
        };
        state.captures.remove(index);
        if let Some(layout) = layout {
            state.layout = Some(layout);
        }
        let current_layout = state.layout;
        let layout_valid = match guard.layout {
            Some(before) => current_layout == Some(before),
            None => true,
        };
        let valid = state.generation == guard.generation && layout_valid;
        Ok(CaptureDone {
            valid,
            generation: state.generation,
            pending: state.captures.is_empty() && state.pending.is_some(),
            layout: current_layout,
        })
    }

    /// Records a layout change the app made outside this policy: a pane or
    /// window resize, or a navigation that changed the page. A capture that
    /// began before it is stale. The app already owns those actions; this only
    /// keeps the capture gate honest about them.
    pub fn note_layout_change(&self) -> Generation {
        let mut state = self.state.borrow_mut();
        state.generation = state.generation.next();
        state.generation
    }

    /// Records the actual host layout and invalidates captures from before it.
    /// Use this from `PanelPage::set_bounds` when the frame changes; it lets
    /// the capture gate compare the pane, not only an opaque generation.
    pub fn note_layout(&self, layout: Layout) -> Generation {
        let mut state = self.state.borrow_mut();
        state.layout = Some(layout);
        state.generation = state.generation.next();
        state.generation
    }

    /// Applies a deferred setting once every capture has ended. Returns `None`
    /// while a capture still holds the page or when nothing was deferred.
    pub async fn settle(&self, host: &impl Host) -> Result<Option<Outcome>, Error> {
        let next = {
            let state = self.state.borrow();
            if !state.captures.is_empty() || state.mutating {
                return Ok(None);
            }
            state.pending.clone()
        };
        let Some(next) = next else {
            return Ok(None);
        };
        self.apply(host, next).await.map(Some)
    }
}

impl State {
    fn plan_for(&self, next: &Settings) -> Vec<Command> {
        if !self.known {
            return full_plan(next, self.zoom_owned);
        }
        let previous = &self.desired;
        let mut commands = Vec::new();
        let touch_changed = previous
            .viewport
            .map(Viewport::touch_enabled)
            .unwrap_or(false)
            != next.viewport.map(Viewport::touch_enabled).unwrap_or(false);
        if previous.viewport != next.viewport {
            commands.push(Command::DeviceMetrics(next.viewport));
        }
        if touch_changed {
            commands.push(Command::Touch {
                enabled: next.viewport.map(Viewport::touch_enabled).unwrap_or(false),
                max_points: next.viewport.map(Viewport::touch_points).unwrap_or(1),
            });
        }
        if previous.zoom != next.zoom {
            commands.push(Command::Zoom(next.zoom.unwrap_or(1.0)));
        }
        if previous.media != next.media {
            commands.push(Command::Media(next.media));
        }
        if previous.geolocation != next.geolocation {
            commands.push(Command::Geolocation(next.geolocation));
        }
        if previous.offline != next.offline {
            commands.push(Command::Offline(next.offline));
        }
        commands
    }
}

fn full_plan(next: &Settings, zoom_owned: bool) -> Vec<Command> {
    let mut commands = vec![
        Command::DeviceMetrics(next.viewport),
        Command::Touch {
            enabled: next.viewport.map(Viewport::touch_enabled).unwrap_or(false),
            max_points: next.viewport.map(Viewport::touch_points).unwrap_or(1),
        },
    ];
    if next.zoom.is_some() || zoom_owned {
        commands.push(Command::Zoom(next.zoom.unwrap_or(1.0)));
    }
    commands.push(Command::Media(next.media));
    commands.push(Command::Geolocation(next.geolocation));
    commands.push(Command::Offline(next.offline));
    commands
}

/// A change error. `Apply` carries the command that failed and the generation
/// after the page was left unsettled, so a caller can say what happened and
/// resync.
#[derive(Clone, Debug, PartialEq)]
pub enum Error {
    InvalidViewport(&'static str),
    InvalidZoom(f64),
    /// Native zoom would change every same-origin tab in a shared partition.
    ZoomNeedsOwnContext,
    /// A fixed viewport already owns the page's CSS size.
    ZoomWithFixedViewport,
    /// CEF accepted the call but did not report the level the page should be
    /// at. The environment is left unsettled so a resync can recover.
    ZoomUnconfirmed {
        expected: f64,
        actual: Option<f64>,
        generation: Generation,
    },
    InvalidLocation(&'static str),
    Busy(&'static str),
    UnknownCapture(u64),
    Apply {
        command: Command,
        why: String,
        generation: Generation,
    },
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::InvalidViewport(why) => write!(f, "{why}"),
            Error::InvalidZoom(factor) => write!(f, "{factor} is not a usable zoom factor"),
            Error::ZoomNeedsOwnContext => f.write_str(
                "Page zoom needs a tab with its own isolated Browser profile; \
                 this tab shares a Chromium storage partition with another tab.",
            ),
            Error::ZoomWithFixedViewport => {
                f.write_str("Reset the fixed viewport before changing page zoom.")
            }
            Error::ZoomUnconfirmed {
                expected,
                actual,
                generation,
            } => write!(
                f,
                "page zoom was not confirmed at generation {}: expected level {expected}, observed {}",
                generation.value(),
                actual.map_or_else(|| "none".to_owned(), |level| level.to_string())
            ),
            Error::InvalidLocation(why) => write!(f, "{why}"),
            Error::Busy(why) => write!(f, "{why}"),
            Error::UnknownCapture(id) => write!(f, "capture {id} is not on this page"),
            Error::Apply {
                command,
                why,
                generation,
            } => write!(
                f,
                "{} failed at generation {}: {why}",
                command.method(),
                generation.value()
            ),
        }
    }
}

impl std::error::Error for Error {}

/// What the environment adapter needs from a page. It carries a typed
/// `Command`, never a caller-supplied DevTools method name, so the environment
/// cannot become a raw DevTools passthrough. `PanelPage` implements it below
/// with its existing bridge and typed CEF host.
pub trait Host {
    fn command(&self, command: Command) -> oneshot::Receiver<Result<Json, String>>;
    fn set_zoom_level(&self, level: f64);
    /// CEF's currently applied logarithmic zoom level, when the host has one.
    /// Zoom completion compares this with the level it asked for rather than
    /// claiming success from the call alone.
    fn zoom_level(&self) -> Option<f64> {
        None
    }
    /// CEF's configured default level. `set_zoom_level(0.0)` restores this,
    /// which is not necessarily level 0.0 or factor 1.0.
    fn default_zoom_level(&self) -> Option<f64> {
        None
    }
}

impl Host for super::PanelPage {
    fn command(&self, command: Command) -> oneshot::Receiver<Result<Json, String>> {
        let Some((method, params)) = command.devtools() else {
            let (tx, rx) = oneshot::channel();
            let _ = tx.send(Err("zoom is not a DevTools command".to_owned()));
            return rx;
        };
        super::PanelPage::devtools(self, method, params)
    }

    fn set_zoom_level(&self, level: f64) {
        // Keep the existing load-time re-application working after an origin
        // commit: Shared::apply_zoom reads this same field.
        if let Ok(mut desired) = self.shared.zoom_level.lock() {
            *desired = Some(level);
        }
        if let Some(host) = self.browser.host() {
            if (host.zoom_level() - level).abs() > 1e-6 {
                host.set_zoom_level(level);
            }
        }
    }

    fn zoom_level(&self) -> Option<f64> {
        self.browser.host().map(|host| host.zoom_level())
    }

    fn default_zoom_level(&self) -> Option<f64> {
        self.browser.host().map(|host| host.default_zoom_level())
    }
}

/// A size in host points.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Size {
    pub width: f64,
    pub height: f64,
}

impl Size {
    pub fn new(width: f64, height: f64) -> Self {
        Self { width, height }
    }

    fn normalized(self) -> Self {
        Self {
            width: self.width.max(1.0).round(),
            height: self.height.max(1.0).round(),
        }
    }
}

/// Where a fixed viewport is drawn inside the pane, and the scale that keeps
/// all of it reachable. The pane is the actual one from the layout slot; there
/// is no comparison width here.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Layout {
    pub canvas: Size,
    /// The viewport's top-left and size in host points.
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    /// Host points per CSS pixel times the browser zoom factor.
    pub scale: f64,
    pub zoom: f64,
    pub fills_panel: bool,
}

impl Layout {
    pub fn viewport_rect(self) -> (f64, f64, f64, f64) {
        (self.x, self.y, self.width, self.height)
    }

    /// Maps a point in the pane to the page's CSS viewport, if it is over the
    /// page at all. The inverse of `from_page`.
    pub fn to_page(self, x: f64, y: f64) -> Option<(f64, f64)> {
        if self.scale <= 0.0 || x < self.x || y < self.y {
            return None;
        }
        let width = self.width;
        let height = self.height;
        if x > self.x + width || y > self.y + height {
            return None;
        }
        Some(((x - self.x) / self.scale, (y - self.y) / self.scale))
    }

    pub fn to_window(self, x: f64, y: f64) -> (f64, f64) {
        (self.x + x * self.scale, self.y + y * self.scale)
    }
}

/// Lays a fixed viewport in the pane at the actual pane size, scaling down
/// only when it would not otherwise fit. The page is centred, so its own
/// controls and the app's overlays both stay reachable. A `None` viewport is
/// the page's own full-pane layout.
pub fn layout(canvas: Size, viewport: Option<Viewport>, zoom: f64) -> Layout {
    let canvas = canvas.normalized();
    let zoom = normalized_zoom(zoom);
    let Some(viewport) = viewport else {
        // The pane's own viewport zooms with the page: the host extent stays
        // the canvas while one CSS pixel covers `zoom` host points. This is
        // what maps a live target or annotation point at any pane width.
        return Layout {
            canvas,
            x: 0.0,
            y: 0.0,
            width: canvas.width,
            height: canvas.height,
            scale: zoom,
            zoom,
            fills_panel: true,
        };
    };
    let rendered_width = f64::from(viewport.width) * zoom;
    let rendered_height = f64::from(viewport.height) * zoom;
    let scale = (canvas.width / rendered_width)
        .min(canvas.height / rendered_height)
        .clamp(0.0, 1.0);
    let width = rendered_width * scale;
    let height = rendered_height * scale;
    Layout {
        canvas,
        x: ((canvas.width - width) / 2.0).max(0.0).round(),
        y: ((canvas.height - height) / 2.0).max(0.0).round(),
        width,
        height,
        scale: scale * zoom,
        zoom,
        fills_panel: false,
    }
}

/// A hidden page Chromium still has to paint needs a size no larger than the
/// window, or a capture loses its far edge (T3 Code's hidden viewport rule).
pub fn hidden_size(
    canvas: Size,
    viewport: Option<Viewport>,
    zoom: f64,
    content: Option<ContentSize>,
    last: Option<Size>,
) -> Size {
    let canvas = canvas.normalized();
    let zoom = normalized_zoom(zoom);
    if let Some(viewport) = viewport {
        return Size {
            width: (f64::from(viewport.width) * zoom)
                .min(canvas.width)
                .max(1.0)
                .round(),
            height: (f64::from(viewport.height) * zoom)
                .min(canvas.height)
                .max(1.0)
                .round(),
        };
    }
    if let Some(content) = content {
        if content.scale.is_finite() && content.scale > 0.0 {
            return Size {
                width: (content.width / content.scale).max(1.0),
                height: (content.height / content.scale).max(1.0),
            };
        }
    }
    last.unwrap_or(canvas)
}

/// A page's drawn size and the capture scale that goes with it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ContentSize {
    pub width: f64,
    pub height: f64,
    pub scale: f64,
}

/// The scale a hidden page's picture takes so it fits the window. A zero
/// window (minimised) is a scale of one, never zero, so painting continues.
pub fn hidden_fit_scale(hidden: Size, window: Size) -> f64 {
    if hidden.width <= 0.0 || hidden.height <= 0.0 || window.width <= 0.0 || window.height <= 0.0 {
        return 1.0;
    }
    (window.width / hidden.width)
        .min(window.height / hidden.height)
        .min(1.0)
}

fn normalized_zoom(zoom: f64) -> f64 {
    if zoom.is_finite() && zoom > 0.0 {
        zoom
    } else {
        1.0
    }
}

/// A screenshot clip in the page's CSS viewport, so the capture's coordinate
/// space is the viewport itself rather than a pane width or a fixed test size.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Clip {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub scale: f64,
}

impl Clip {
    pub fn json(self) -> Json {
        json!({
            "x": self.x,
            "y": self.y,
            "width": self.width,
            "height": self.height,
            "scale": self.scale,
        })
    }
}

/// The clip for a page under a fixed viewport. No viewport override means
/// the caller captures the pane's own view, as it does today.
pub fn screenshot_clip(viewport: Option<Viewport>) -> Option<Clip> {
    viewport.map(|viewport| Clip {
        x: 0.0,
        y: 0.0,
        width: f64::from(viewport.width),
        height: f64::from(viewport.height),
        scale: 1.0,
    })
}

/// Whether a captured picture belongs to the viewport and ratio it was asked
/// for. Chromium may answer in CSS pixels, device pixels, or a capped bitmap,
/// so all three are accepted; an unrelated size (an old layout, or a fixed
/// comparison width) is not. Orca's offscreen viewport-capture gate.
pub fn image_matches_viewport(
    image: (u32, u32),
    viewport: Option<Viewport>,
    max: (u32, u32),
) -> bool {
    let Some(viewport) = viewport else {
        return true;
    };
    if image.0 == 0 || image.1 == 0 {
        return false;
    }
    let css = (viewport.width, viewport.height);
    let device = (
        (f64::from(viewport.width) * viewport.device_scale_factor).round() as u32,
        (f64::from(viewport.height) * viewport.device_scale_factor).round() as u32,
    );
    let scaled = scale_to_fit(device, max);
    near(image, css) || near(image, device) || near(image, scaled)
}

fn scale_to_fit(size: (u32, u32), max: (u32, u32)) -> (u32, u32) {
    if max.0 == 0 || max.1 == 0 {
        return size;
    }
    let width = f64::from(size.0);
    let height = f64::from(size.1);
    let scale = (f64::from(max.0) / width)
        .min(f64::from(max.1) / height)
        .min(1.0);
    (
        (width * scale).round() as u32,
        (height * scale).round() as u32,
    )
}

fn near(actual: (u32, u32), expected: (u32, u32)) -> bool {
    let close = |a: u32, b: u32| {
        let a = f64::from(a);
        let b = f64::from(b);
        (a - b).abs() <= (2.0_f64).max(b * 0.02)
    };
    close(actual.0, expected.0) && close(actual.1, expected.1)
}

/// A resize edge, as a viewport rail has eight.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Edge {
    North,
    NorthEast,
    East,
    SouthEast,
    South,
    SouthWest,
    West,
    NorthWest,
}

impl Edge {
    fn east(self) -> bool {
        matches!(self, Edge::NorthEast | Edge::East | Edge::SouthEast)
    }

    fn west(self) -> bool {
        matches!(self, Edge::NorthWest | Edge::West | Edge::SouthWest)
    }

    fn north(self) -> bool {
        matches!(self, Edge::NorthWest | Edge::North | Edge::NorthEast)
    }

    fn south(self) -> bool {
        matches!(self, Edge::SouthWest | Edge::South | Edge::SouthEast)
    }
}

/// Resizes a freeform viewport from a pointer delta, respecting the same
/// minimum, maximum and area as its schema and keeping an optional aspect
/// ratio. A zoomed page moves its CSS edge by `delta / zoom`.
pub fn resize_viewport(
    start: ViewportSize,
    delta: Size,
    zoom: f64,
    edge: Edge,
    aspect: Option<f64>,
) -> ViewportSize {
    let zoom = normalized_zoom(zoom);
    let horizontal = if edge.east() {
        delta.width
    } else if edge.west() {
        -delta.width
    } else {
        0.0
    };
    let vertical = if edge.south() {
        delta.height
    } else if edge.north() {
        -delta.height
    } else {
        0.0
    };
    let desired_width = f64::from(start.width) + horizontal / zoom;
    let desired_height = f64::from(start.height) + vertical / zoom;
    let min_aspect = f64::from(MIN_DIMENSION) / f64::from(MAX_DIMENSION);
    let max_aspect = f64::from(MAX_DIMENSION) / f64::from(MIN_DIMENSION);
    if let Some(aspect) =
        aspect.filter(|aspect| aspect.is_finite() && (min_aspect..=max_aspect).contains(aspect))
    {
        let controls_width = horizontal != 0.0;
        let controls_height = vertical != 0.0;
        let width_axis = if controls_width && !controls_height {
            true
        } else if controls_height && !controls_width {
            false
        } else {
            let width_change =
                (desired_width - f64::from(start.width)).abs() / f64::from(start.width.max(1));
            let height_change =
                (desired_height - f64::from(start.height)).abs() / f64::from(start.height.max(1));
            width_change >= height_change
        };
        return resize_at_aspect(
            if width_axis {
                desired_width
            } else {
                desired_height
            },
            aspect,
            width_axis,
        );
    }
    let mut width = clamp_dimension(desired_width.round() as i64);
    let mut height = clamp_dimension(desired_height.round() as i64);
    if u64::from(width) * u64::from(height) <= MAX_AREA {
        return ViewportSize { width, height };
    }
    if horizontal.abs() >= vertical.abs() {
        width = ((MAX_AREA / u64::from(height)) as u32).max(MIN_DIMENSION);
    } else {
        height = ((MAX_AREA / u64::from(width)) as u32).max(MIN_DIMENSION);
    }
    ViewportSize { width, height }
}

fn clamp_dimension(value: i64) -> u32 {
    value.clamp(i64::from(MIN_DIMENSION), i64::from(MAX_DIMENSION)) as u32
}

fn resize_at_aspect(desired: f64, aspect: f64, width_axis: bool) -> ViewportSize {
    let minimum = f64::from(MIN_DIMENSION);
    let maximum = f64::from(MAX_DIMENSION);
    if width_axis {
        let minimum = (minimum.max(minimum * aspect)).ceil();
        let maximum = maximum
            .min(maximum * aspect)
            .min((MAX_AREA_F64 * aspect).sqrt())
            .floor();
        let mut width = desired.round().clamp(minimum, maximum.max(minimum));
        let mut height = (width / aspect).round();
        while width * height > MAX_AREA_F64 && width > minimum {
            width -= 1.0;
            height = (width / aspect).round();
        }
        ViewportSize {
            width: width as u32,
            height: height as u32,
        }
    } else {
        let minimum = (minimum.max(minimum / aspect)).ceil();
        let maximum = maximum
            .min(maximum / aspect)
            .min((MAX_AREA_F64 / aspect).sqrt())
            .floor();
        let mut height = desired.round().clamp(minimum, maximum.max(minimum));
        let mut width = (height * aspect).round();
        while width * height > MAX_AREA_F64 && height > minimum {
            height -= 1.0;
            width = (height * aspect).round();
        }
        ViewportSize {
            width: width as u32,
            height: height as u32,
        }
    }
}

/// Resizes from one of the viewport's rails, keeping the grabbed rail under
/// the pointer across the point where a centred viewport starts to fit. T3
/// Code's rail rule, ported with the same arithmetic.
pub fn resize_from_rail(
    start: ViewportSize,
    pointer: Size,
    available: ViewportSize,
    zoom: f64,
    edge: Edge,
    aspect: Option<f64>,
) -> ViewportSize {
    let zoom = normalized_zoom(zoom);
    let available_width = f64::from(available.width);
    let available_height = f64::from(available.height);
    let start_width = f64::from(start.width) * zoom;
    let start_height = f64::from(start.height) * zoom;
    let desired_width = if edge.east() {
        resize_from_end_rail(start_width, pointer.width, available_width)
    } else if edge.west() {
        resize_from_start_rail(start_width, pointer.width, available_width)
    } else {
        start_width
    };
    let desired_height = if edge.south() {
        resize_from_end_rail(start_height, pointer.height, available_height)
    } else if edge.north() {
        resize_from_start_rail(start_height, pointer.height, available_height)
    } else {
        start_height
    };
    let width_delta = desired_width - start_width;
    let height_delta = desired_height - start_height;
    resize_viewport(
        start,
        Size::new(
            if edge.west() {
                -width_delta
            } else {
                width_delta
            },
            if edge.north() {
                -height_delta
            } else {
                height_delta
            },
        ),
        zoom,
        edge,
        aspect,
    )
}

fn resize_from_end_rail(start: f64, pointer_delta: f64, available: f64) -> f64 {
    let start_edge = if start < available {
        (available + start) / 2.0
    } else {
        start
    };
    let target_edge = start_edge + pointer_delta;
    if target_edge <= available {
        target_edge * 2.0 - available
    } else {
        target_edge
    }
}

fn resize_from_start_rail(start: f64, pointer_delta: f64, available: f64) -> f64 {
    if start > available {
        let distance_to_fit = start - available;
        if pointer_delta <= distance_to_fit {
            start - pointer_delta
        } else {
            available - (pointer_delta - distance_to_fit) * 2.0
        }
    } else {
        let target_edge = (available - start) / 2.0 + pointer_delta;
        if target_edge >= 0.0 {
            available - target_edge * 2.0
        } else {
            available - target_edge
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::executor::block_on;
    use std::cell::RefCell;
    use std::future::Future;
    use std::task::{Context, Poll};

    #[derive(Default)]
    struct FakeHost {
        calls: RefCell<Vec<(&'static str, Json)>>,
        zooms: RefCell<Vec<f64>>,
        zoom_level: RefCell<f64>,
        default_zoom_level: RefCell<f64>,
        ignore_zoom: RefCell<bool>,
        fail: RefCell<Option<&'static str>>,
    }

    impl Host for FakeHost {
        fn command(&self, command: Command) -> oneshot::Receiver<Result<Json, String>> {
            let (method, params) = command.devtools().expect("a DevTools command");
            self.calls.borrow_mut().push((method, params));
            let (tx, rx) = oneshot::channel();
            let result = match *self.fail.borrow() {
                Some(failed) if failed == method => Err("the page closed".to_owned()),
                _ => Ok(json!({})),
            };
            let _ = tx.send(result);
            rx
        }

        fn set_zoom_level(&self, level: f64) {
            self.zooms.borrow_mut().push(level);
            if !*self.ignore_zoom.borrow() {
                *self.zoom_level.borrow_mut() = if level == 0.0 {
                    *self.default_zoom_level.borrow()
                } else {
                    level
                };
            }
        }

        fn zoom_level(&self) -> Option<f64> {
            Some(*self.zoom_level.borrow())
        }

        fn default_zoom_level(&self) -> Option<f64> {
            Some(*self.default_zoom_level.borrow())
        }
    }

    #[derive(Default)]
    struct PendingHost {
        calls: RefCell<Vec<&'static str>>,
        held: RefCell<Vec<oneshot::Sender<Result<Json, String>>>>,
    }

    impl Host for PendingHost {
        fn command(&self, command: Command) -> oneshot::Receiver<Result<Json, String>> {
            self.calls.borrow_mut().push(command.method());
            let (tx, rx) = oneshot::channel();
            self.held.borrow_mut().push(tx);
            rx
        }

        fn set_zoom_level(&self, _level: f64) {}
    }

    fn viewport() -> Viewport {
        Viewport::device(390, 844, 2.0, true)
    }

    fn applied(outcome: Outcome) -> Generation {
        match outcome {
            Outcome::Applied { generation } => generation,
            other => panic!("expected an apply, got {other:?}"),
        }
    }

    #[test]
    fn default_is_the_pages_own_environment() {
        let settings = Settings::default();
        assert_eq!(settings.viewport, None);
        assert_eq!(settings.zoom, None);
        assert_eq!(settings.media, Media::default());
        assert_eq!(settings.geolocation, None);
        assert!(!settings.offline);
        assert!(settings.validate().is_ok());
        let environment = Environment::new();
        assert!(environment.is_settled());
        assert_eq!(environment.generation(), Generation::default());
        assert_eq!(environment.capture_count(), 0);
    }

    #[test]
    fn presets_are_known_modes_not_mutable_defaults() {
        assert_eq!(Preset::MobileM.viewport().width, 375);
        assert_eq!(Preset::MobileM.viewport().device_scale_factor, 2.0);
        assert!(Preset::MobileM.viewport().touch_enabled());
        assert!(!Preset::Desktop.viewport().touch_enabled());
        assert_eq!(Preset::ALL.len(), 7);
    }

    #[test]
    fn viewport_validation_uses_the_pinned_schema() {
        assert!(Viewport::new(MIN_DIMENSION, MIN_DIMENSION)
            .validate()
            .is_ok());
        assert!(Viewport::new(MIN_DIMENSION - 1, 600).validate().is_err());
        assert!(Viewport::new(600, MAX_DIMENSION + 1).validate().is_err());
        assert!(Viewport::new(MAX_DIMENSION, MAX_DIMENSION)
            .validate()
            .is_err());
        for ratio in [0.0, -1.0, f64::NAN, f64::INFINITY, 20.0] {
            assert!(Viewport::device(390, 844, ratio, true).validate().is_err());
        }
    }

    #[test]
    fn a_viewport_plan_sets_metrics_and_touch_together() {
        let environment = Environment::new();
        let host = FakeHost::default();
        let settings = Settings {
            viewport: Some(viewport()),
            ..Settings::default()
        };
        let generation = applied(block_on(environment.apply(&host, settings.clone())).unwrap());
        assert_eq!(generation.value(), 1);
        let calls = host.calls.borrow();
        assert_eq!(calls[0].0, "Emulation.setDeviceMetricsOverride");
        assert_eq!(calls[0].1["width"], 390);
        assert_eq!(calls[0].1["height"], 844);
        assert_eq!(calls[0].1["deviceScaleFactor"], 2.0);
        assert_eq!(calls[0].1["mobile"], true);
        assert_eq!(calls[1].0, "Emulation.setTouchEmulationEnabled");
        assert_eq!(calls[1].1["enabled"], true);
        assert_eq!(calls[1].1["maxTouchPoints"], TOUCH_POINTS);
        // A second identical apply does nothing.
        drop(calls);
        assert_eq!(
            block_on(environment.apply(&host, settings)).unwrap(),
            Outcome::Unchanged
        );
        assert_eq!(host.calls.borrow().len(), 2);
    }

    #[test]
    fn clearing_the_viewport_clears_metrics_and_touch() {
        let environment = Environment::new();
        let host = FakeHost::default();
        let fixed = Settings {
            viewport: Some(viewport()),
            ..Settings::default()
        };
        block_on(environment.apply(&host, fixed)).unwrap();
        host.calls.borrow_mut().clear();
        let outcome = block_on(environment.apply(&host, Settings::default())).unwrap();
        assert!(matches!(outcome, Outcome::Applied { .. }));
        let calls = host.calls.borrow();
        assert_eq!(calls[0].0, "Emulation.clearDeviceMetricsOverride");
        assert_eq!(calls[1].0, "Emulation.setTouchEmulationEnabled");
        assert_eq!(calls[1].1["enabled"], false);
    }

    #[test]
    fn media_is_only_sent_when_it_changes() {
        let environment = Environment::new();
        let host = FakeHost::default();
        let settings = Settings {
            media: Media {
                color_scheme: Some(ColorScheme::Dark),
                reduced_motion: Some(ReducedMotion::Reduce),
            },
            ..Settings::default()
        };
        block_on(environment.apply(&host, settings)).unwrap();
        let call = host.calls.borrow()[0].clone();
        assert_eq!(call.0, "Emulation.setEmulatedMedia");
        assert_eq!(call.1["features"][0]["name"], "prefers-color-scheme");
        assert_eq!(call.1["features"][0]["value"], "dark");
        assert_eq!(call.1["features"][1]["value"], "reduce");
        host.calls.borrow_mut().clear();
        block_on(environment.apply(&host, Settings::default())).unwrap();
        let cleared = host.calls.borrow()[0].clone();
        assert_eq!(cleared.1["features"][0]["value"], "");
        assert_eq!(cleared.1["features"][1]["value"], "");
    }

    #[test]
    fn geolocation_and_offline_are_separate_page_scoped_steps() {
        let environment = Environment::new();
        let host = FakeHost::default();
        let settings = Settings {
            geolocation: Some(Geolocation::with_accuracy(35.6812, 139.7671, 25.0)),
            offline: true,
            ..Settings::default()
        };
        block_on(environment.apply(&host, settings)).unwrap();
        let calls = host.calls.borrow();
        assert_eq!(calls[0].0, "Emulation.setGeolocationOverride");
        assert_eq!(calls[0].1["latitude"], 35.6812);
        assert_eq!(calls[0].1["longitude"], 139.7671);
        assert_eq!(calls[0].1["accuracy"], 25.0);
        assert_eq!(calls[1].0, "Network.emulateNetworkConditions");
        assert_eq!(calls[1].1["offline"], true);
        assert_eq!(calls[1].1["downloadThroughput"], -1);
        drop(calls);
        let other = Environment::new();
        let other_host = FakeHost::default();
        block_on(other.apply(&other_host, Settings::default())).unwrap();
        // The second page got only its own full plan, not the first page's
        // location or offline state.
        assert!(other_host
            .calls
            .borrow()
            .iter()
            .all(|(method, _)| *method != "Network.emulateNetworkConditions"));
        assert_eq!(other.settings().geolocation, None);
    }

    #[test]
    fn invalid_geolocation_is_refused_before_any_command() {
        let environment = Environment::new();
        let host = FakeHost::default();
        let settings = Settings {
            geolocation: Some(Geolocation::new(91.0, 0.0)),
            ..Settings::default()
        };
        assert!(block_on(environment.apply(&host, settings)).is_err());
        assert!(host.calls.borrow().is_empty());
    }

    #[test]
    fn settled_zoom_uses_the_cef_level_and_the_existing_conversion() {
        let environment = Environment::new();
        let host = FakeHost::default();
        let outcome = environment.set_zoom_settled(&host, 1.5).unwrap();
        let level = crate::preview_rules::zoom_level(1.5).unwrap();
        assert_eq!(
            outcome,
            ZoomOutcome::Settled {
                generation: Generation(1),
                level
            }
        );
        assert_eq!(host.zooms.borrow().as_slice(), &[level]);
        assert_eq!(environment.settings().zoom, Some(1.5));
        assert!(environment.set_zoom_settled(&host, 0.0).is_err());
        assert!(environment.set_zoom_settled(&host, f64::NAN).is_err());
    }

    #[test]
    fn a_zoom_set_by_the_existing_call_site_is_left_alone() {
        let environment = Environment::new();
        let host = FakeHost::default();
        let settings = Settings {
            media: Media {
                color_scheme: Some(ColorScheme::Dark),
                ..Media::default()
            },
            ..Settings::default()
        };
        block_on(environment.apply(&host, settings)).unwrap();
        block_on(environment.resync(&host)).unwrap();
        // Neither the media change nor the load-time resync took zoom
        // ownership, so PanelPage::set_zoom_factor's own level stays.
        assert!(host.zooms.borrow().is_empty());
        // Once this environment does set a zoom, clearing it is explicit.
        environment.set_zoom_settled(&host, 1.5).unwrap();
        block_on(environment.apply(&host, Settings::default())).unwrap();
        assert_eq!(host.zooms.borrow().last().copied(), Some(0.0));
    }

    #[test]
    fn page_zoom_refuses_a_shared_storage_partition_before_the_host() {
        let environment = Environment::new();
        let host = FakeHost::default();
        let error = environment
            .set_page_zoom(&host, 1.5, PageZoomScope::Shared)
            .unwrap_err();
        assert_eq!(error, Error::ZoomNeedsOwnContext);
        assert!(error.to_string().contains("own isolated Browser profile"));
        assert!(host.zooms.borrow().is_empty());
        assert_eq!(environment.settings().zoom, None);
        assert_eq!(environment.generation(), Generation::default());
        // A reset is still refused on a shared host, even when this page
        // never owned a zoom.
        assert_eq!(
            environment
                .reset_page_zoom(&host, PageZoomScope::Shared)
                .unwrap_err(),
            Error::ZoomNeedsOwnContext
        );
        assert!(host.zooms.borrow().is_empty());
    }

    #[test]
    fn page_zoom_on_an_owned_partition_changes_only_that_environment() {
        let first = Environment::new();
        let second = Environment::new();
        let first_host = FakeHost::default();
        let second_host = FakeHost::default();
        let level = crate::preview_rules::zoom_level(1.5).unwrap();

        assert_eq!(
            first
                .set_page_zoom(&first_host, 1.5, PageZoomScope::PerPage)
                .unwrap(),
            ZoomOutcome::Settled {
                generation: Generation(1),
                level
            }
        );
        assert_eq!(first.settings().zoom, Some(1.5));
        assert_eq!(first_host.zooms.borrow().as_slice(), &[level]);

        // The same-origin sibling gets no host call and keeps its own state.
        assert_eq!(second.settings().zoom, None);
        assert_eq!(second.generation(), Generation::default());
        assert!(second_host.zooms.borrow().is_empty());

        assert_eq!(
            first
                .set_page_zoom(&first_host, 1.5, PageZoomScope::PerPage)
                .unwrap(),
            ZoomOutcome::Unchanged {
                generation: Generation(1),
                level
            }
        );
        assert_eq!(first_host.zooms.borrow().len(), 1);
        assert!(second_host.zooms.borrow().is_empty());
    }

    #[test]
    fn page_zoom_is_resent_by_the_load_resync() {
        let environment = Environment::new();
        let host = FakeHost::default();
        let level = crate::preview_rules::zoom_level(1.5).unwrap();
        environment
            .set_page_zoom(&host, 1.5, PageZoomScope::PerPage)
            .unwrap();
        host.zooms.borrow_mut().clear();
        block_on(environment.resync(&host)).unwrap();
        assert_eq!(host.zooms.borrow().as_slice(), &[level]);
        assert_eq!(environment.settings().zoom, Some(1.5));
        assert!(environment.is_settled());
    }

    #[test]
    fn a_shared_reset_refuses_an_owned_zoom_without_changing_the_host() {
        let environment = Environment::new();
        let host = FakeHost::default();
        let level = crate::preview_rules::zoom_level(1.5).unwrap();
        environment
            .set_page_zoom(&host, 1.5, PageZoomScope::PerPage)
            .unwrap();
        let error = environment
            .reset_page_zoom(&host, PageZoomScope::Shared)
            .unwrap_err();
        assert_eq!(error, Error::ZoomNeedsOwnContext);
        assert_eq!(environment.settings().zoom, Some(1.5));
        assert_eq!(host.zooms.borrow().as_slice(), &[level]);
    }

    #[test]
    fn page_zoom_denies_while_a_capture_holds_the_page() {
        let environment = Environment::new();
        let host = FakeHost::default();
        let guard = environment.begin_capture().unwrap();
        assert_eq!(
            environment
                .set_page_zoom(&host, 1.5, PageZoomScope::PerPage)
                .unwrap_err(),
            Error::Busy("a capture is using this page")
        );
        assert!(host.zooms.borrow().is_empty());
        assert_eq!(environment.pending(), None);
        assert_eq!(environment.settings().zoom, None);
        environment.end_capture(guard).unwrap();

        let level = crate::preview_rules::zoom_level(1.5).unwrap();
        assert_eq!(
            environment
                .set_page_zoom(&host, 1.5, PageZoomScope::PerPage)
                .unwrap(),
            ZoomOutcome::Settled {
                generation: Generation(1),
                level
            }
        );
        assert_eq!(host.zooms.borrow().as_slice(), &[level]);
        assert_eq!(environment.settings().zoom, Some(1.5));

        assert_eq!(
            environment
                .reset_page_zoom(&host, PageZoomScope::PerPage)
                .unwrap(),
            ZoomOutcome::Settled {
                generation: Generation(2),
                level: 0.0
            }
        );
        assert_eq!(environment.settings().zoom, None);
        assert_eq!(host.zooms.borrow().last().copied(), Some(0.0));
    }

    #[test]
    fn page_zoom_refuses_a_fixed_viewport() {
        let environment = Environment::new();
        let host = FakeHost::default();
        let fixed = Settings {
            viewport: Some(viewport()),
            ..Settings::default()
        };
        block_on(environment.apply(&host, fixed)).unwrap();
        let error = environment
            .set_page_zoom(&host, 1.5, PageZoomScope::PerPage)
            .unwrap_err();
        assert_eq!(error, Error::ZoomWithFixedViewport);
        assert!(host.zooms.borrow().is_empty());
        assert_eq!(environment.settings().zoom, None);
    }

    #[test]
    fn page_zoom_reset_uses_the_configured_default_level() {
        let environment = Environment::new();
        let host = FakeHost::default();
        *host.default_zoom_level.borrow_mut() = 0.75;
        let level = crate::preview_rules::zoom_level(1.5).unwrap();
        environment
            .set_page_zoom(&host, 1.5, PageZoomScope::PerPage)
            .unwrap();
        assert_eq!(environment.settings().zoom, Some(1.5));

        assert_eq!(
            environment
                .reset_page_zoom(&host, PageZoomScope::PerPage)
                .unwrap(),
            ZoomOutcome::Settled {
                generation: Generation(2),
                level: 0.75
            }
        );
        assert_eq!(environment.settings().zoom, None);
        assert_eq!(host.zooms.borrow().as_slice(), &[level, 0.0]);
        assert_eq!(*host.zoom_level.borrow(), 0.75);

        // A factor of 1.0 is the same CEF reset, not a forced level 0.0.
        assert_eq!(
            environment
                .set_page_zoom(&host, 1.0, PageZoomScope::PerPage)
                .unwrap(),
            ZoomOutcome::Unchanged {
                generation: Generation(2),
                level: 0.75
            }
        );
        assert_eq!(environment.settings().zoom, None);
    }

    #[test]
    fn an_unconfirmed_page_zoom_leaves_the_environment_unsettled() {
        let environment = Environment::new();
        let host = FakeHost::default();
        *host.ignore_zoom.borrow_mut() = true;
        let expected = crate::preview_rules::zoom_level(1.5).unwrap();
        assert_eq!(
            environment
                .set_page_zoom(&host, 1.5, PageZoomScope::PerPage)
                .unwrap_err(),
            Error::ZoomUnconfirmed {
                expected,
                actual: Some(0.0),
                generation: Generation(1)
            }
        );
        assert!(!environment.is_settled());
        assert_eq!(environment.settings().zoom, None);
        assert_eq!(host.zooms.borrow().as_slice(), &[expected]);
    }

    #[test]
    fn zoom_layout_keeps_page_points_and_crops_at_any_pane_width() {
        let page_point = (25.0, 30.0);
        for width in [800.0, 1200.0, 1600.0] {
            for zoom in [0.5, 1.0, 1.5, 2.0] {
                let placed = layout(Size::new(width, 900.0), None, zoom);
                assert!((placed.zoom - zoom).abs() < 1e-9);
                assert!((placed.scale - zoom).abs() < 1e-9);
                assert!((placed.width - width).abs() < 1e-9);
                assert!((placed.height - 900.0).abs() < 1e-9);

                let window = placed.to_window(page_point.0, page_point.1);
                assert!((window.0 - page_point.0 * zoom).abs() < 1e-9);
                assert!((window.1 - page_point.1 * zoom).abs() < 1e-9);
                let round_trip = placed.to_page(window.0, window.1).unwrap();
                assert!((round_trip.0 - page_point.0).abs() < 1e-9);
                assert!((round_trip.1 - page_point.1).abs() < 1e-9);

                // The page's CSS viewport follows zoom, not the pane width.
                assert!((placed.width / placed.scale - width / zoom).abs() < 1e-9);
            }
        }
        // The pane's own page captures the CSS viewport, not a pane crop.
        assert!(screenshot_clip(None).is_none());
    }

    #[test]
    fn a_viewport_with_zoom_sends_metrics_then_zoom_and_keeps_both_on_resync() {
        let environment = Environment::new();
        let host = FakeHost::default();
        let settings = Settings {
            viewport: Some(viewport()),
            zoom: Some(1.5),
            ..Settings::default()
        };
        block_on(environment.apply(&host, settings)).unwrap();
        let methods: Vec<_> = host
            .calls
            .borrow()
            .iter()
            .map(|(method, _)| *method)
            .collect();
        assert_eq!(
            methods,
            vec![
                "Emulation.setDeviceMetricsOverride",
                "Emulation.setTouchEmulationEnabled"
            ]
        );
        let level = crate::preview_rules::zoom_level(1.5).unwrap();
        assert_eq!(host.zooms.borrow().as_slice(), &[level]);
        host.calls.borrow_mut().clear();
        host.zooms.borrow_mut().clear();
        block_on(environment.resync(&host)).unwrap();
        assert!(host
            .calls
            .borrow()
            .iter()
            .any(|(method, _)| *method == "Emulation.setDeviceMetricsOverride"));
        assert_eq!(host.zooms.borrow().as_slice(), &[level]);
    }

    #[test]
    fn a_zoom_after_a_deferred_change_keeps_the_change() {
        let environment = Environment::new();
        let host = FakeHost::default();
        let guard = environment.begin_capture().unwrap();
        let settings = Settings {
            viewport: Some(viewport()),
            ..Settings::default()
        };
        block_on(environment.apply(&host, settings)).unwrap();
        environment.end_capture(guard).unwrap();
        // No capture now, but the viewport change is still deferred; the
        // settled zoom joins it rather than dropping it.
        assert!(matches!(
            environment.set_zoom_settled(&host, 1.5).unwrap(),
            ZoomOutcome::Deferred { .. }
        ));
        assert!(host.zooms.borrow().is_empty());
        block_on(environment.settle(&host)).unwrap().unwrap();
        assert_eq!(environment.settings().viewport, Some(viewport()));
        assert_eq!(environment.settings().zoom, Some(1.5));
        assert_eq!(host.zooms.borrow().len(), 1);
    }

    #[test]
    fn a_new_capture_waits_for_a_deferred_change_to_settle() {
        let environment = Environment::new();
        let host = FakeHost::default();
        let guard = environment.begin_capture().unwrap();
        let settings = Settings {
            offline: true,
            ..Settings::default()
        };
        block_on(environment.apply(&host, settings)).unwrap();
        environment.end_capture(guard).unwrap();
        assert!(environment.begin_capture().is_err());
        block_on(environment.settle(&host)).unwrap().unwrap();
        assert!(environment.begin_capture().is_ok());
    }

    #[test]
    fn a_capture_defers_changes_and_ends_with_the_same_generation() {
        let environment = Environment::new();
        let host = FakeHost::default();
        let guard = environment.begin_capture().unwrap();
        assert_eq!(environment.capture_count(), 1);
        let settings = Settings {
            viewport: Some(viewport()),
            ..Settings::default()
        };
        let outcome = block_on(environment.apply(&host, settings.clone())).unwrap();
        assert_eq!(
            outcome,
            Outcome::Deferred {
                generation: Generation(0),
                captures: 1
            }
        );
        assert!(host.calls.borrow().is_empty());
        assert_eq!(environment.pending(), Some(settings));
        let done = environment.end_capture(guard).unwrap();
        assert!(done.valid);
        assert!(done.pending);
        let settled = block_on(environment.settle(&host)).unwrap().unwrap();
        assert!(matches!(settled, Outcome::Applied { .. }));
        assert_eq!(environment.settings().viewport, Some(viewport()));
        assert!(environment.pending().is_none());
    }

    #[test]
    fn a_change_after_a_capture_makes_its_picture_stale() {
        let environment = Environment::new();
        let host = FakeHost::default();
        let guard = environment.begin_capture().unwrap();
        assert!(environment.end_capture(guard).unwrap().valid);
        let settings = Settings {
            offline: true,
            ..Settings::default()
        };
        block_on(environment.apply(&host, settings)).unwrap();
        // The next capture sees the new generation. A later change makes that
        // picture stale, even though it was taken while no change was pending.
        let guard = environment.begin_capture().unwrap();
        assert_eq!(guard.generation(), environment.generation());
        // A pane resize is the app's action, outside this policy; the next
        // capture sees it through the generation.
        environment.note_layout_change();
        let done = environment.end_capture(guard).unwrap();
        assert!(!done.valid);
        assert!(!done.pending);
    }

    #[test]
    fn a_host_layout_change_is_compared_without_a_generation_bump() {
        let environment = Environment::new();
        let before = layout(Size::new(1000.0, 800.0), Some(viewport()), 1.0);
        let after = layout(Size::new(1200.0, 800.0), Some(viewport()), 1.0);
        let guard = environment.begin_capture_at(before).unwrap();
        let done = environment.end_capture_at(guard, Some(after)).unwrap();
        assert!(!done.valid);
        assert_eq!(done.layout, Some(after));
        // The same layout is still valid.
        let guard = environment.begin_capture_at(after).unwrap();
        let done = environment.end_capture_at(guard, Some(after)).unwrap();
        assert!(done.valid);
    }

    #[test]
    fn note_layout_is_what_a_later_capture_compares_against() {
        let environment = Environment::new();
        let before = layout(Size::new(1000.0, 800.0), Some(viewport()), 1.0);
        let after = layout(Size::new(1200.0, 800.0), Some(viewport()), 1.0);
        environment.note_layout(before);
        let guard = environment.begin_capture().unwrap();
        assert_eq!(guard.layout(), Some(before));
        environment.note_layout(after);
        let done = environment.end_capture(guard).unwrap();
        assert!(!done.valid);
        assert_eq!(done.layout, Some(after));
    }

    #[test]
    fn dropping_an_apply_future_releases_the_page_as_unsettled() {
        let environment = Environment::new();
        let host = PendingHost::default();
        let settings = Settings {
            offline: true,
            ..Settings::default()
        };
        let mut applying = Box::pin(environment.apply(&host, settings));
        let waker = futures::task::noop_waker();
        let mut task = Context::from_waker(&waker);
        assert!(matches!(applying.as_mut().poll(&mut task), Poll::Pending));
        assert!(!host.calls.borrow().is_empty());
        assert!(environment.state.borrow().mutating);
        drop(applying);
        assert!(!environment.state.borrow().mutating);
        assert!(!environment.is_settled());
        assert_eq!(environment.generation().value(), 1);
        // An unsettled environment is refused for capture, not silently used.
        assert!(environment.begin_capture().is_err());
    }

    #[test]
    fn a_capture_cannot_start_while_a_change_is_landing() {
        let environment = Environment::new();
        // This is the same state an await inside apply would leave: the
        // mutation flag is checked before every capture.
        environment.state.borrow_mut().mutating = true;
        assert!(matches!(
            environment.begin_capture(),
            Err(Error::Busy("a page environment change is still landing"))
        ));
        environment.state.borrow_mut().mutating = false;
    }

    #[test]
    fn an_unsettled_environment_refuses_a_capture() {
        let environment = Environment::new();
        environment.state.borrow_mut().known = false;
        assert!(environment.begin_capture().is_err());
    }

    #[test]
    fn an_unsettled_environment_refuses_page_zoom() {
        let environment = Environment::new();
        let host = FakeHost::default();
        environment.state.borrow_mut().known = false;
        assert_eq!(
            environment
                .set_page_zoom(&host, 1.5, PageZoomScope::PerPage)
                .unwrap_err(),
            Error::Busy("the page environment is unsettled after a failed change")
        );
        assert!(host.zooms.borrow().is_empty());
    }

    #[test]
    fn a_failed_command_leaves_the_environment_unsettled_and_resends_everything() {
        let environment = Environment::new();
        let host = FakeHost::default();
        *host.fail.borrow_mut() = Some("Emulation.setDeviceMetricsOverride");
        let settings = Settings {
            viewport: Some(viewport()),
            ..Settings::default()
        };
        assert!(matches!(
            block_on(environment.apply(&host, settings.clone())),
            Err(Error::Apply { .. })
        ));
        assert!(!environment.is_settled());
        assert_eq!(environment.generation().value(), 1);
        // The retry is a full plan, not a diff from a half-applied state.
        *host.fail.borrow_mut() = None;
        host.calls.borrow_mut().clear();
        block_on(environment.apply(&host, settings)).unwrap();
        assert!(environment.is_settled());
        assert_eq!(host.calls.borrow().len(), 5);
        assert_eq!(host.zooms.borrow().len(), 0);
    }

    #[test]
    fn duplicate_end_capture_is_refused() {
        let environment = Environment::new();
        let guard = environment.begin_capture().unwrap();
        environment.end_capture(guard).unwrap();
        assert!(matches!(
            environment.end_capture(guard),
            Err(Error::UnknownCapture(_))
        ));
    }

    #[test]
    fn layout_uses_the_actual_pane_and_keeps_the_page_reachable() {
        let pane = Size::new(1000.0, 800.0);
        let fitted = layout(pane, Some(viewport()), 1.0);
        assert!(fitted.width <= pane.width);
        assert!(fitted.height <= pane.height);
        assert!(fitted.x >= 0.0 && fitted.y >= 0.0);
        assert!(fitted.x + fitted.width <= pane.width + 1.0);
        assert!(fitted.y + fitted.height <= pane.height + 1.0);
        assert!((fitted.scale - 800.0 / 844.0).abs() < 1e-9);
        // Not a fixed 960-wide comparison: the same viewport in a wider pane
        // gets a larger layout while still fitting.
        let wider = layout(Size::new(1440.0, 900.0), Some(viewport()), 1.0);
        assert!(wider.width > fitted.width);
        assert!(wider.x + wider.width <= 1440.0);
        assert!(wider.y + wider.height <= 900.0);
    }

    #[test]
    fn a_larger_than_pane_viewport_scales_down_instead_of_clipping() {
        let pane = Size::new(800.0, 600.0);
        let layout = layout(pane, Some(Viewport::device(1920, 1080, 1.0, false)), 1.0);
        assert!(layout.scale < 1.0);
        assert!(layout.width <= 800.0);
        assert!(layout.height <= 600.0);
        assert_eq!(
            layout.viewport_rect(),
            (layout.x, layout.y, layout.width, layout.height)
        );
    }

    #[test]
    fn page_and_pane_points_round_trip() {
        let layout = layout(Size::new(1000.0, 800.0), Some(viewport()), 1.0);
        let (x, y) = layout.to_window(195.0, 422.0);
        let (page_x, page_y) = layout.to_page(x, y).unwrap();
        assert!((page_x - 195.0).abs() < 1e-9);
        assert!((page_y - 422.0).abs() < 1e-9);
        assert!(layout.to_page(-1.0, 0.0).is_none());
    }

    #[test]
    fn hidden_pages_fit_the_window_and_never_scale_to_zero() {
        let hidden = hidden_size(
            Size::new(1400.0, 1000.0),
            Some(Viewport::new(1440, 1700)),
            1.0,
            None,
            None,
        );
        assert_eq!(hidden, Size::new(1400.0, 1000.0));
        assert_eq!(hidden_fit_scale(hidden, Size::new(1400.0, 1000.0)), 1.0);
        assert!(
            (hidden_fit_scale(Size::new(1440.0, 1700.0), Size::new(1400.0, 1000.0))
                - 1000.0 / 1700.0)
                .abs()
                < 1e-9
        );
        assert_eq!(
            hidden_fit_scale(Size::new(1440.0, 900.0), Size::new(0.0, 0.0)),
            1.0
        );
    }

    #[test]
    fn a_capture_clip_is_the_viewport_not_the_pane() {
        let clip = screenshot_clip(Some(viewport())).unwrap();
        assert_eq!(clip.width, 390.0);
        assert_eq!(clip.height, 844.0);
        assert_eq!(clip.scale, 1.0);
        assert_eq!(clip.json()["width"], 390.0);
        assert!(screenshot_clip(None).is_none());
    }

    #[test]
    fn a_capture_matches_css_device_or_capped_pixels() {
        let viewport = viewport();
        assert!(image_matches_viewport((390, 844), Some(viewport), (0, 0)));
        assert!(image_matches_viewport((780, 1688), Some(viewport), (0, 0)));
        assert!(image_matches_viewport(
            (390, 844),
            Some(viewport),
            (200, 200)
        ));
        assert!(!image_matches_viewport((960, 720), Some(viewport), (0, 0)));
        assert!(!image_matches_viewport((0, 0), Some(viewport), (0, 0)));
        assert!(image_matches_viewport((1, 1), None, (0, 0)));
    }

    #[test]
    fn a_guard_carries_its_generation_viewport_and_clip() {
        let environment = Environment::new();
        let settings = Settings {
            viewport: Some(viewport()),
            ..Settings::default()
        };
        let host = FakeHost::default();
        block_on(environment.apply(&host, settings)).unwrap();
        let guard = environment.begin_capture().unwrap();
        assert_eq!(guard.generation(), environment.generation());
        assert_eq!(guard.viewport(), Some(viewport()));
        assert_eq!(guard.clip().unwrap().width, 390.0);
        assert!(guard.accepts((780, 1688), (0, 0)));
        environment.end_capture(guard).unwrap();
    }

    #[test]
    fn resize_from_rail_keeps_the_grabbed_edge_under_the_pointer() {
        let available = ViewportSize::new(1120, 818);
        assert_eq!(
            resize_from_rail(
                ViewportSize::new(1120, 818),
                Size::new(-100.0, -50.0),
                available,
                1.0,
                Edge::SouthEast,
                None
            ),
            ViewportSize::new(920, 718)
        );
        assert_eq!(
            resize_from_rail(
                ViewportSize::new(800, 600),
                Size::new(300.0, 0.0),
                ViewportSize::new(1200, 800),
                1.0,
                Edge::East,
                None
            ),
            ViewportSize::new(1300, 600)
        );
        assert_eq!(
            resize_from_rail(
                ViewportSize::new(560, 409),
                Size::new(-100.0, 0.0),
                available,
                2.0,
                Edge::East,
                None
            ),
            ViewportSize::new(460, 409)
        );
    }

    #[test]
    fn resize_viewport_stays_inside_the_schema() {
        let resized = resize_viewport(
            ViewportSize::new(800, 600),
            Size::new(10_000.0, 10_000.0),
            1.0,
            Edge::SouthEast,
            None,
        );
        assert!(resized.width <= MAX_DIMENSION);
        assert!(resized.height <= MAX_DIMENSION);
        assert!(u64::from(resized.width) * u64::from(resized.height) <= MAX_AREA);
    }
}

/*
Orca's MIT notice, for the browser environment and screencast work adapted
above (https://github.com/stablyai/orca, commit
1d0435cbba5ac4665fe71b2db2e3486fb2920005):

MIT License

Copyright (c) 2026 Lovecast Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/

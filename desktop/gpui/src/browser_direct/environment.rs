//! Typed, per-page environment requests for the direct Browser surface.
//!
//! This is a deliberately narrow adapter over
//! `threadbear_web::environment::Environment`. It accepts only explicit
//! emulated viewport/reset, a known device preset, color-scheme or
//! reduced-motion choices, offline, and an explicit geolocation set/reset.
//! It does not expose raw DevTools, cookie/header changes, permission
//! elevation, user-agent glue, launch flags, extensions or DOM scripts.
//!
//! A preset is an emulated CSS viewport choice. It is not a request to resize
//! the app's Browser pane, and no field here depends on the pane's width. The
//! pane can have any width; its own layout is reported separately through
//! `Environment::note_layout` / `CaptureLease::begin_at`.
//!
//! JSON for `Request` (one `setting` per command):
//!
//! ```text
//! {"setting":"viewport","width":390,"height":844,"deviceScaleFactor":2,"mobile":true,"touch":true}
//! {"setting":"reset_viewport"}
//! {"setting":"preset","preset":"mobile-m"}
//! {"setting":"media","color_scheme":"dark","reduced_motion":"reduce"}
//! {"setting":"media","color_scheme":"system"}
//! {"setting":"offline","offline":true}
//! {"setting":"geolocation","latitude":35.6812,"longitude":139.7671,"accuracy":25}
//! {"setting":"reset_geolocation"}
//! ```
//!
//! `execute` keeps the web layer's distinction between:
//! - `NotExecuted`: nothing reached the page (bad request, busy capture,
//!   unsettled environment);
//! - `PartlyApplied`: at least one command may have reached the page before a
//!   later one failed or the request was dropped. The Environment is left
//!   unsettled and must be resynced;
//! - `Deferred`: a capture holds the page, so the request waits in the
//!   Environment rather than changing the page under the picture.
//!
//! `CaptureLease` is a `Drop` guard: return, timeout, or futures cancellation
//! releases the capture claim. `finish_at` compares the actual host layout at
//! the end, so a late pane resize invalidates the picture rather than being
//! mistaken for the captured host.
//!
//! Manual CEF/fixture exercise (run by the parent, not from this checkout):
//! 1. Open a Browser tab on a local fixture whose page reads `screen.width`,
//!    `devicePixelRatio`, `matchMedia`, geolocation and an offline fetch.
//! 2. Send `preset: mobile-m`, then `viewport: 800x600` and `reset_viewport`
//!    while the side pane stays at several different widths. The page's
//!    emulated size must follow the request, never the pane width.
//! 3. Take a fixture screenshot through the existing capture command, then
//!    resize the side pane between `CaptureLease::begin_at` and `finish_at`;
//!    the lease must still release and `CaptureDone::valid` must be false.
//! 4. Repeat with a timeout/dropped request and check
//!    `Environment::capture_count() == 0` and that the next capture can begin.
//! 5. Set and clear media, offline and geolocation, checking the page's own
//!    values after each; use the app's normal observation, not a new script.
//!
//! Adapted from T3 Code at `46c0db9b2753a4b3501c039be16ff0bac8d86000`
//! (`ServerBrowser.ts`'s capture lock, late viewport changes and the rule that
//! a report is read back rather than assumed) and Orca at
//! `1d0435cbba5ac4665fe71b2db2e3486fb2920005`
//! (`browser-screencast-emulated-viewport.ts`'s emulation generation and
//! stale-crop rejection, and `browser-screencast-viewport-fit.ts`'s CSS/DPR
//! comparison). MIT notices: `browser_direct/T3-LICENSE` and
//! `browser_direct/ORCA-LICENSE`.

#![allow(
    dead_code,
    reason = "the Browser direct command and capture call sites use this typed surface; the inline tests exercise it until they land"
)]

use serde::Deserialize;
use serde_json::{json, Value};
use threadbear_web::environment::{
    CaptureDone, CaptureGuard, Clip, ColorScheme, Environment, Error as EnvironmentError,
    Geolocation, Host, Layout, Outcome, Preset, ReducedMotion, Settings, Viewport,
};
use threadbear_web::PanelPage;

/// A preset name as the runner and UI use it. It maps to the immutable preset
/// table in the web environment; it is never a pane width.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum PresetName {
    MobileS,
    MobileM,
    MobileL,
    Tablet,
    Laptop,
    LaptopL,
    Desktop,
}

impl PresetName {
    fn preset(self) -> Preset {
        match self {
            Self::MobileS => Preset::MobileS,
            Self::MobileM => Preset::MobileM,
            Self::MobileL => Preset::MobileL,
            Self::Tablet => Preset::Tablet,
            Self::Laptop => Preset::Laptop,
            Self::LaptopL => Preset::LaptopL,
            Self::Desktop => Preset::Desktop,
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum ColorSchemeSetting {
    Light,
    Dark,
    /// Drop the emulation and use the page/system preference again.
    System,
}

impl ColorSchemeSetting {
    fn value(self) -> Option<ColorScheme> {
        match self {
            Self::Light => Some(ColorScheme::Light),
            Self::Dark => Some(ColorScheme::Dark),
            Self::System => None,
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum ReducedMotionSetting {
    Reduce,
    NoPreference,
    /// Drop the emulation and use the page/system preference again.
    System,
}

impl ReducedMotionSetting {
    fn value(self) -> Option<ReducedMotion> {
        match self {
            Self::Reduce => Some(ReducedMotion::Reduce),
            Self::NoPreference => Some(ReducedMotion::NoPreference),
            Self::System => None,
        }
    }
}

/// The only environment changes an agent-facing Browser command can ask for.
/// Missing media fields leave that feature alone; `System` clears it.
#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(tag = "setting", rename_all = "snake_case")]
pub(crate) enum Request {
    Viewport {
        width: u32,
        height: u32,
        #[serde(
            default = "default_device_scale_factor",
            rename = "deviceScaleFactor",
            alias = "device_scale_factor"
        )]
        device_scale_factor: f64,
        #[serde(default)]
        mobile: bool,
        #[serde(default)]
        touch: bool,
    },
    ResetViewport,
    Preset {
        preset: PresetName,
    },
    Media {
        #[serde(default, alias = "colorScheme")]
        color_scheme: Option<ColorSchemeSetting>,
        #[serde(default, alias = "reducedMotion")]
        reduced_motion: Option<ReducedMotionSetting>,
    },
    Offline {
        offline: bool,
    },
    Geolocation {
        latitude: f64,
        longitude: f64,
        #[serde(default)]
        accuracy: Option<f64>,
    },
    ResetGeolocation,
}

fn default_device_scale_factor() -> f64 {
    1.0
}

impl Request {
    /// Applies this narrow request to the current page settings. This touches
    /// only the selected field(s); a viewport preset never changes pane
    /// layout or any field of `Layout`.
    fn into_settings(self, mut settings: Settings) -> Result<Settings, Failure> {
        match self {
            Self::Viewport {
                width,
                height,
                device_scale_factor,
                mobile,
                touch,
            } => {
                let viewport = Viewport {
                    width,
                    height,
                    device_scale_factor,
                    mobile,
                    touch: touch || mobile,
                };
                viewport
                    .validate()
                    .map_err(|error| Failure::NotExecuted(error.to_string()))?;
                settings.viewport = Some(viewport);
            }
            Self::ResetViewport => settings.viewport = None,
            Self::Preset { preset } => settings.viewport = Some(preset.preset().viewport()),
            Self::Media {
                color_scheme,
                reduced_motion,
            } => {
                if color_scheme.is_none() && reduced_motion.is_none() {
                    return Err(Failure::NotExecuted(
                        "Specify color_scheme or reduced_motion.".to_owned(),
                    ));
                }
                if let Some(choice) = color_scheme {
                    settings.media.color_scheme = choice.value();
                }
                if let Some(choice) = reduced_motion {
                    settings.media.reduced_motion = choice.value();
                }
            }
            Self::Offline { offline } => settings.offline = offline,
            Self::Geolocation {
                latitude,
                longitude,
                accuracy,
            } => {
                settings.geolocation = Some(Geolocation::with_accuracy(
                    latitude,
                    longitude,
                    accuracy.unwrap_or(1.0),
                ));
            }
            Self::ResetGeolocation => settings.geolocation = None,
        }
        Ok(settings)
    }
}

/// A typed result the caller can turn into its own result schema.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Response {
    Applied { generation: u64 },
    Unchanged { generation: u64 },
    Deferred { generation: u64, captures: usize },
}

impl Response {
    pub(crate) fn json(self) -> Value {
        match self {
            Self::Applied { generation } => {
                json!({"status":"done","generation":generation})
            }
            Self::Unchanged { generation } => {
                json!({"status":"done","generation":generation,"unchanged":true})
            }
            Self::Deferred {
                generation,
                captures,
            } => json!({
                "status":"deferred",
                "generation":generation,
                "captures":captures,
            }),
        }
    }
}

impl Response {
    fn from_outcome(outcome: Outcome, environment: &Environment) -> Self {
        match outcome {
            Outcome::Applied { generation } => Self::Applied {
                generation: generation.value(),
            },
            Outcome::Unchanged => Self::Unchanged {
                generation: environment.generation().value(),
            },
            Outcome::Deferred {
                generation,
                captures,
            } => Self::Deferred {
                generation: generation.value(),
                captures,
            },
        }
    }
}

/// A refusal or partial dispatch, kept distinct from a successful/deferred
/// outcome. The parent maps this to `not_executed` or `outcome_unknown`; it
/// must resync the Environment after `PartlyApplied`.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Failure {
    NotExecuted(String),
    PartlyApplied {
        command: &'static str,
        reason: String,
        generation: u64,
    },
}

impl Failure {
    pub(crate) fn json(&self) -> Value {
        match self {
            Self::NotExecuted(reason) => json!({"status":"not_executed","reason":reason}),
            Self::PartlyApplied {
                command,
                reason,
                generation,
            } => json!({
                "status":"outcome_unknown",
                "reason":reason,
                "command":command,
                "generation":generation,
            }),
        }
    }
}

impl From<EnvironmentError> for Failure {
    fn from(error: EnvironmentError) -> Self {
        match error {
            EnvironmentError::Apply {
                command,
                why,
                generation,
            } => Self::PartlyApplied {
                command: command.method(),
                reason: why,
                generation: generation.value(),
            },
            other => Self::NotExecuted(other.to_string()),
        }
    }
}

/// Applies one narrowed request to one page's Environment. The caller must
/// already have resolved the page and own the existing per-tab serialization;
/// this function itself refuses while a capture is active or an earlier
/// change is still landing.
pub(crate) async fn execute(
    page: &PanelPage,
    environment: &Environment,
    request: Request,
) -> Result<Response, Failure> {
    apply_to(page, environment, request).await
}

async fn apply_to<H: Host>(
    host: &H,
    environment: &Environment,
    request: Request,
) -> Result<Response, Failure> {
    let next = request.into_settings(environment.settings())?;
    environment
        .apply(host, next)
        .await
        .map(|outcome| Response::from_outcome(outcome, environment))
        .map_err(Failure::from)
}

/// A capture claim that is always released. `begin` records the host layout;
/// `finish_at` compares the layout at the end of the picture, so a late pane
/// resize invalidates it. Dropping the lease (return, timeout or future
/// cancellation) calls `end_capture` too.
#[must_use = "the lease releases the capture when dropped; keep it until the picture is read"]
pub(crate) struct CaptureLease<'a> {
    environment: &'a Environment,
    guard: Option<CaptureGuard>,
    layout: Option<Layout>,
}

impl<'a> CaptureLease<'a> {
    /// Starts a capture. Pass the actual placed layout from
    /// `threadbear_web::environment::layout`; `None` uses the layout already
    /// recorded by `Environment::note_layout`.
    pub(crate) fn begin(
        environment: &'a Environment,
        layout: Option<Layout>,
    ) -> Result<Self, EnvironmentError> {
        let guard = match layout {
            Some(layout) => environment.begin_capture_at(layout),
            None => environment.begin_capture(),
        }?;
        Ok(Self {
            environment,
            guard: Some(guard),
            layout,
        })
    }

    /// Starts a capture at an explicit host layout. This is the common call;
    /// `begin(..., None)` uses a layout previously recorded by the app.
    pub(crate) fn begin_at(
        environment: &'a Environment,
        layout: Layout,
    ) -> Result<Self, EnvironmentError> {
        Self::begin(environment, Some(layout))
    }

    pub(crate) fn guard(&self) -> Option<CaptureGuard> {
        self.guard
    }

    pub(crate) fn layout(&self) -> Option<Layout> {
        self.layout
    }

    pub(crate) fn clip(&self) -> Option<Clip> {
        self.guard.and_then(CaptureGuard::clip)
    }

    pub(crate) fn accepts(&self, image_size: (u32, u32), max: (u32, u32)) -> bool {
        self.guard
            .is_some_and(|guard| guard.accepts(image_size, max))
    }

    /// Releases the lease and compares it with the layout at the start.
    pub(crate) fn finish(mut self) -> Result<CaptureDone, EnvironmentError> {
        self.take_and_end(None)
    }

    /// Releases the lease and compares the start layout with the actual
    /// layout now. Use this after the image is read; a pane resize in between
    /// makes `CaptureDone::valid` false.
    pub(crate) fn finish_at(mut self, layout: Layout) -> Result<CaptureDone, EnvironmentError> {
        self.take_and_end(Some(layout))
    }

    fn take_and_end(&mut self, layout: Option<Layout>) -> Result<CaptureDone, EnvironmentError> {
        let Some(guard) = self.guard.take() else {
            return Err(EnvironmentError::Busy("capture lease already finished"));
        };
        match layout {
            Some(layout) => self.environment.end_capture_at(guard, Some(layout)),
            None => self.environment.end_capture(guard),
        }
    }
}

impl Drop for CaptureLease<'_> {
    fn drop(&mut self) {
        if let Some(guard) = self.guard.take() {
            // A dropped request cannot report a result; releasing the page is
            // the only thing that must happen. `finish_at` is for callers
            // that need the validity answer.
            let _ = self.environment.end_capture(guard);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::channel::oneshot;
    use futures::executor::block_on;
    use std::cell::RefCell;
    use threadbear_web::environment::{layout, Command, Media, Size};

    #[derive(Default)]
    struct FakeHost {
        calls: RefCell<Vec<&'static str>>,
        fail: RefCell<Option<&'static str>>,
    }

    impl Host for FakeHost {
        fn command(&self, command: Command) -> oneshot::Receiver<Result<Value, String>> {
            self.calls.borrow_mut().push(command.method());
            let (tx, rx) = oneshot::channel();
            let result = match *self.fail.borrow() {
                Some(failed) if failed == command.method() => Err("the page closed".to_owned()),
                _ => Ok(json!({})),
            };
            let _ = tx.send(result);
            rx
        }

        fn set_zoom_level(&self, _level: f64) {}
    }

    fn viewport() -> Viewport {
        Viewport::device(390, 844, 2.0, true)
    }

    #[test]
    fn a_flattened_parent_command_can_carry_the_request() {
        #[derive(Deserialize)]
        #[serde(tag = "action", rename_all = "snake_case")]
        enum ParentCommand {
            Environment {
                #[serde(flatten)]
                request: Request,
            },
        }
        let command: ParentCommand = serde_json::from_value(json!({
            "action":"environment","setting":"preset","preset":"mobile-m"
        }))
        .unwrap();
        match command {
            ParentCommand::Environment { request } => {
                assert_eq!(
                    request,
                    Request::Preset {
                        preset: PresetName::MobileM
                    }
                );
            }
        }
    }

    #[test]
    fn json_requests_decode_to_the_narrow_types() {
        let viewport: Request = serde_json::from_value(json!({
            "setting":"viewport","width":390,"height":844,
            "deviceScaleFactor":2,"mobile":true
        }))
        .unwrap();
        assert_eq!(
            viewport,
            Request::Viewport {
                width: 390,
                height: 844,
                device_scale_factor: 2.0,
                mobile: true,
                touch: false,
            }
        );
        let preset: Request =
            serde_json::from_value(json!({"setting":"preset","preset":"laptop-l"})).unwrap();
        assert_eq!(
            preset,
            Request::Preset {
                preset: PresetName::LaptopL
            }
        );
        let media: Request = serde_json::from_value(json!({
            "setting":"media","colorScheme":"system","reducedMotion":"no-preference"
        }))
        .unwrap();
        assert_eq!(
            media,
            Request::Media {
                color_scheme: Some(ColorSchemeSetting::System),
                reduced_motion: Some(ReducedMotionSetting::NoPreference),
            }
        );
        let geo: Request = serde_json::from_value(json!({
            "setting":"geolocation","latitude":35.0,"longitude":139.0
        }))
        .unwrap();
        assert_eq!(
            geo,
            Request::Geolocation {
                latitude: 35.0,
                longitude: 139.0,
                accuracy: None,
            }
        );
    }

    #[test]
    fn preset_is_a_viewport_choice_not_a_pane_width() {
        let settings = Request::Preset {
            preset: PresetName::MobileM,
        }
        .into_settings(Settings::default())
        .unwrap();
        assert_eq!(settings.viewport, Some(Preset::MobileM.viewport()));
        assert_eq!(settings.viewport.unwrap().width, 375);
        // The request has no pane-width field. A different pane width cannot
        // change what this request asks the page for.
        let same = Request::Preset {
            preset: PresetName::MobileM,
        }
        .into_settings(Settings::default())
        .unwrap();
        assert_eq!(same, settings);
    }

    #[test]
    fn explicit_viewport_and_reset_touch_only_the_viewport() {
        let settings = Request::Viewport {
            width: 800,
            height: 600,
            device_scale_factor: 1.0,
            mobile: false,
            touch: false,
        }
        .into_settings(Settings {
            offline: true,
            ..Settings::default()
        })
        .unwrap();
        assert_eq!(settings.viewport, Some(Viewport::new(800, 600)));
        assert!(settings.offline);
        let reset = Request::ResetViewport.into_settings(settings).unwrap();
        assert_eq!(reset.viewport, None);
        assert!(reset.offline);
    }

    #[test]
    fn media_system_clears_one_choice_and_leaves_the_other() {
        let settings = Request::Media {
            color_scheme: Some(ColorSchemeSetting::Dark),
            reduced_motion: Some(ReducedMotionSetting::Reduce),
        }
        .into_settings(Settings::default())
        .unwrap();
        let settings = Request::Media {
            color_scheme: Some(ColorSchemeSetting::System),
            reduced_motion: None,
        }
        .into_settings(settings)
        .unwrap();
        assert_eq!(settings.media.color_scheme, None);
        assert_eq!(settings.media.reduced_motion, Some(ReducedMotion::Reduce));
    }

    #[test]
    fn media_with_no_choice_is_refused_before_dispatch() {
        let error = Request::Media {
            color_scheme: None,
            reduced_motion: None,
        }
        .into_settings(Settings::default())
        .unwrap_err();
        assert!(matches!(error, Failure::NotExecuted(_)));
    }

    #[test]
    fn geolocation_set_and_reset_are_explicit() {
        let settings = Request::Geolocation {
            latitude: 35.6812,
            longitude: 139.7671,
            accuracy: Some(25.0),
        }
        .into_settings(Settings::default())
        .unwrap();
        assert_eq!(
            settings.geolocation,
            Some(Geolocation::with_accuracy(35.6812, 139.7671, 25.0))
        );
        let reset = Request::ResetGeolocation.into_settings(settings).unwrap();
        assert_eq!(reset.geolocation, None);
    }

    #[test]
    fn invalid_viewport_is_not_executed() {
        let error = Request::Viewport {
            width: 1,
            height: 600,
            device_scale_factor: 1.0,
            mobile: false,
            touch: false,
        }
        .into_settings(Settings::default())
        .unwrap_err();
        assert!(matches!(error, Failure::NotExecuted(_)));
    }

    #[test]
    fn offline_is_the_only_field_a_request_changes() {
        let settings = Request::Offline { offline: true }
            .into_settings(Settings::default())
            .unwrap();
        assert!(settings.offline);
        assert_eq!(settings.viewport, None);
        assert_eq!(settings.media, Media::default());
        assert_eq!(settings.geolocation, None);
    }

    #[test]
    fn unchanged_reports_the_current_generation() {
        let environment = Environment::new();
        let host = FakeHost::default();
        let first = block_on(apply_to(
            &host,
            &environment,
            Request::Offline { offline: true },
        ))
        .unwrap();
        assert!(matches!(first, Response::Applied { generation: 1 }));
        let second = block_on(apply_to(
            &host,
            &environment,
            Request::Offline { offline: true },
        ))
        .unwrap();
        assert_eq!(
            second,
            Response::Unchanged {
                generation: environment.generation().value()
            }
        );
        assert_eq!(second.json()["unchanged"], true);
    }

    #[test]
    fn a_busy_capture_defers_without_sending_a_command() {
        let environment = Environment::new();
        let host = FakeHost::default();
        let guard = environment.begin_capture().unwrap();
        let response = block_on(apply_to(
            &host,
            &environment,
            Request::Offline { offline: true },
        ))
        .unwrap();
        assert_eq!(
            response,
            Response::Deferred {
                generation: 0,
                captures: 1
            }
        );
        assert!(host.calls.borrow().is_empty());
        environment.end_capture(guard).unwrap();
    }

    #[test]
    fn a_partial_command_failure_is_distinguished_from_a_refusal() {
        let environment = Environment::new();
        let host = FakeHost::default();
        *host.fail.borrow_mut() = Some("Network.emulateNetworkConditions");
        let failure = block_on(apply_to(
            &host,
            &environment,
            Request::Offline { offline: true },
        ))
        .unwrap_err();
        let json = failure.json();
        match failure {
            Failure::PartlyApplied {
                command,
                generation,
                ..
            } => {
                assert_eq!(command, "Network.emulateNetworkConditions");
                assert_eq!(generation, 1);
            }
            other => panic!("expected a partial failure, got {other:?}"),
        }
        assert!(!environment.is_settled());
        assert_eq!(json["status"], "outcome_unknown");
        assert_eq!(json["command"], "Network.emulateNetworkConditions");
    }

    #[test]
    fn capture_lease_releases_on_drop() {
        let environment = Environment::new();
        {
            let _lease = CaptureLease::begin(&environment, None).unwrap();
            assert_eq!(environment.capture_count(), 1);
        }
        assert_eq!(environment.capture_count(), 0);
    }

    #[test]
    fn capture_lease_release_after_a_late_resize_is_invalid() {
        let environment = Environment::new();
        let before = layout(Size::new(1000.0, 800.0), Some(viewport()), 1.0);
        let after = layout(Size::new(1200.0, 800.0), Some(viewport()), 1.0);
        let lease = CaptureLease::begin_at(&environment, before).unwrap();
        let done = lease.finish_at(after).unwrap();
        assert!(!done.valid);
        assert_eq!(environment.capture_count(), 0);
        assert_eq!(done.layout, Some(after));
    }

    #[test]
    fn finish_after_note_layout_keeps_the_new_layout() {
        let environment = Environment::new();
        let before = layout(Size::new(1000.0, 800.0), Some(viewport()), 1.0);
        let after = layout(Size::new(1200.0, 800.0), Some(viewport()), 1.0);
        let lease = CaptureLease::begin(&environment, Some(before)).unwrap();
        environment.note_layout(after);
        let done = lease.finish().unwrap();
        assert!(!done.valid);
        assert_eq!(done.layout, Some(after));
    }

    #[test]
    fn capture_lease_same_layout_is_valid() {
        let environment = Environment::new();
        let host = FakeHost::default();
        block_on(apply_to(
            &host,
            &environment,
            Request::Preset {
                preset: PresetName::MobileM,
            },
        ))
        .unwrap();
        let placed = layout(
            Size::new(1000.0, 800.0),
            Some(Preset::MobileM.viewport()),
            1.0,
        );
        let lease = CaptureLease::begin(&environment, Some(placed)).unwrap();
        assert!(lease.accepts((750, 1334), (8192, 8192)));
        assert!(!lease.accepts((960, 720), (8192, 8192)));
        let done = lease.finish_at(placed).unwrap();
        assert!(done.valid);
        assert!(!done.pending);
    }
}

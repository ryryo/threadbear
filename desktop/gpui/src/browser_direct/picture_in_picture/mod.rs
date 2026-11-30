//! The policy for an image-only picture-in-picture window on one embedded
//! Browser tab.
//!
//! This is a port of T3 Code's screenshot PiP, not its live mini-player:
//! `apps/desktop/src/preview/Manager.ts` at
//! c2fcbd79523e0731a6d0ed354c3ec1e36713bb88, `capturePreviewFrame`
//! (`PICTURE_IN_PICTURE_FRAME_INTERVAL_MS`, JPEG quality, fingerprint dedupe,
//! tab/document recheck) and `openPictureInPicture` (a separate image-only
//! window, always-on-top and floating, shown without taking the person's
//! focus, and closed with its tab). T3's live `ThreadPreviewMiniPlayer` from
//! 46c0db9b is deliberately absent: it renders a live `BrowserSurfaceSlot`
//! and needs native view reparenting plus exclusive input/focus ownership.
//! This module never moves or adopts a live view.
//!
//! The CEF side owns the only capture engine, as it does for the existing
//! screenshot, full-page and PDF paths. This module owns only the reusable
//! narrow policy around it:
//!   * one exact tab and document, by the same load generation, address,
//!     control generation and input count every existing capture checks;
//!   * a bounded JPEG still at 4 fps and quality 70, backing off to 1 fps
//!     after an unchanged still, never faster than T3's 12 fps ceiling;
//!   * one window for the session: a closed window ends capture, and ending
//!     capture returns the window that must be closed;
//!   * stop on close, navigation, loading, protection (human control,
//!     annotation, inspector, native keyboard or an unconfirmed earlier
//!     action) or a changed input count;
//!   * no call that selects, focuses, hides, shows, mutes, scrolls or sends
//!     input to the live page. The caller checks the exact selected page;
//!     this controller never changes selection or visibility.
//!
//! CEF's `Page.captureScreenshot` returns encoded JPEG rather than the raw
//! bitmap T3 fingerprints, so the dedupe here happens after capture and
//! before base64 decode, image upload and a window redraw. It does not save
//! the capture itself. A future raw-pixel source may move the fingerprint
//! before encoding without changing this controller.
//!
//! Copyright (c) 2026 T3 Tools Inc. (MIT; docs/third-party/t3-code-MIT.txt).
#[cfg(target_os = "macos")]
mod cef;
#[cfg(target_os = "macos")]
mod session;
#[cfg(target_os = "macos")]
mod window;

#[cfg(target_os = "macos")]
pub(crate) use session::{close, open, sample, status};

use std::time::{SystemTime, UNIX_EPOCH};

/// T3 Code's `PICTURE_IN_PICTURE_FRAME_INTERVAL_MS` is `ceil(1000 / 12)`,
/// or 84 ms. No policy may ask for a shorter interval than that.
pub(super) const MIN_INTERVAL_MS: u64 = 84;
/// Four frames a second is enough for a still preview and a third of T3's
/// 12 fps capture and IPC traffic.
pub(super) const BASE_INTERVAL_MS: u64 = 250;
/// After an unchanged frame the next try backs off to 1 fps; a changed frame
/// returns to the base interval. A policy may slow down further, but never to
/// a stall that looks frozen.
pub(super) const IDLE_INTERVAL_MS: u64 = 1_000;
pub(super) const MAX_INTERVAL_MS: u64 = 10_000;
/// T3 uses 80. A still preview is smaller at 70 and the caller may lower it.
pub(super) const JPEG_QUALITY: u8 = 70;
/// The same per-image ceiling as the existing Browser screenshot path, kept
/// here so a PiP frame can never become its own larger delivery channel.
pub(super) const MAX_FRAME_BYTES: usize = 2 * 1024 * 1024;
pub(super) const MAX_FRAME_EDGE: u32 = 8192;
pub(super) const MAX_FRAME_PIXELS: u64 = 16 * 1024 * 1024;
/// Stop a session after this many captures in a row fail, rather than leaving
/// a blank window looping forever.
pub(super) const MAX_CAPTURE_ERRORS: u32 = 8;
/// T3's initial and least picture-in-picture content sizes.
pub(super) const PIP_INITIAL_WIDTH: f32 = 480.;
pub(super) const PIP_INITIAL_HEIGHT: f32 = 320.;
pub(super) const PIP_MIN_WIDTH: f32 = 240.;
pub(super) const PIP_MIN_HEIGHT: f32 = 160.;
/// A page can be extremely tall or wide; keep the window itself bounded even
/// when the still's aspect is extreme.
pub(super) const PIP_MAX_EDGE: f32 = 4096.;
/// T3's aspect-ratio change threshold, so a rounding wobble does not resize.
pub(super) const PIP_ASPECT_EPSILON: f32 = 0.002;

/// Port of T3's `fitPictureInPictureContentSize`: keep the current window
/// area, fit the still's aspect, and never go below the minimum content size.
/// A non-finite or non-positive aspect leaves the window as it is.
pub(super) fn fit_content_size(current: (f32, f32), aspect: f32) -> (f32, f32) {
    let current_width = current.0.max(1.0);
    let current_height = current.1.max(1.0);
    if !aspect.is_finite() || aspect <= 0.0 {
        return (current_width, current_height);
    }
    let area = current_width * current_height;
    let mut width = (area * aspect).sqrt();
    let mut height = width / aspect;
    let scale = 1.0_f32
        .max(PIP_MIN_WIDTH / width)
        .max(PIP_MIN_HEIGHT / height);
    width *= scale;
    height *= scale;
    let max_scale = (PIP_MAX_EDGE / width).min(PIP_MAX_EDGE / height).min(1.0);
    width *= max_scale;
    height *= max_scale;
    (width.round(), height.round())
}

/// The exact thread and tab this session belongs to. Nothing here is a path
/// or a URL.
#[derive(Clone, Debug, Hash, PartialEq, Eq)]
pub(super) struct Owner {
    pub(super) thread: String,
    pub(super) tab: String,
}

/// The page state read from the existing CEF/GPUI ownership checks.
///
/// `document` is the app's load generation (`PanelPage::loads`), the same
/// token the screenshot, full-page and PDF paths compare. `url` is the
/// committed address. `generation` is the direct-control generation.
/// `busy` is the existing per-tab command slot; a capture waits while another
/// command is reading or changing the page rather than sharing it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Observation {
    pub(super) owner: Owner,
    pub(super) document: u64,
    pub(super) url: String,
    pub(super) generation: u64,
    pub(super) inputs: u64,
    pub(super) closed: bool,
    pub(super) protected: bool,
    pub(super) loading: bool,
    pub(super) busy: bool,
    pub(super) web_page: bool,
}

/// One JPEG still with its post-capture observation. The caller must take the
/// observation after the capture returns; the source is trusted to have read
/// the same page it just captured.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Frame {
    pub(super) jpeg: Vec<u8>,
    pub(super) width: u32,
    pub(super) height: u32,
    pub(super) quality: u8,
    pub(super) observed: Observation,
}

/// The bounded capture policy. Constructors clamp; fields are private so a
/// caller cannot accidentally ask for T3's 12 fps or an unbounded frame.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Policy {
    interval_ms: u64,
    idle_interval_ms: u64,
    jpeg_quality: u8,
    max_frame_bytes: usize,
    max_frame_edge: u32,
    max_frame_pixels: u64,
    max_capture_errors: u32,
}

impl Default for Policy {
    fn default() -> Self {
        Self {
            interval_ms: BASE_INTERVAL_MS.clamp(MIN_INTERVAL_MS, MAX_INTERVAL_MS),
            idle_interval_ms: IDLE_INTERVAL_MS,
            jpeg_quality: JPEG_QUALITY,
            max_frame_bytes: MAX_FRAME_BYTES,
            max_frame_edge: MAX_FRAME_EDGE,
            max_frame_pixels: MAX_FRAME_PIXELS,
            max_capture_errors: MAX_CAPTURE_ERRORS,
        }
    }
}

impl Policy {
    #[cfg(test)]
    pub(super) fn interval_ms(&self) -> u64 {
        self.interval_ms
    }

    pub(super) fn jpeg_quality(&self) -> u8 {
        self.jpeg_quality
    }

    pub(super) fn max_frame_bytes(&self) -> usize {
        self.max_frame_bytes
    }

    #[cfg(test)]
    pub(super) fn with_interval_ms(mut self, interval_ms: u64) -> Self {
        self.interval_ms = interval_ms.clamp(MIN_INTERVAL_MS, MAX_INTERVAL_MS);
        self.idle_interval_ms = self.idle_interval_ms.max(self.interval_ms);
        self
    }

    #[cfg(test)]
    pub(super) fn with_jpeg_quality(mut self, quality: u8) -> Self {
        self.jpeg_quality = quality.clamp(1, JPEG_QUALITY);
        self
    }

    #[cfg(test)]
    pub(super) fn with_max_frame_bytes(mut self, bytes: usize) -> Self {
        self.max_frame_bytes = bytes.clamp(4, MAX_FRAME_BYTES);
        self
    }

    #[cfg(test)]
    pub(super) fn with_max_capture_errors(mut self, errors: u32) -> Self {
        self.max_capture_errors = errors.clamp(1, MAX_CAPTURE_ERRORS);
        self
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum StartRefusal {
    Closed,
    Protected,
    Loading,
    NotWeb,
    Busy,
    InvalidOwner,
    NotSelected,
    NotReady,
    Changed,
    DocumentUnavailable,
    Unavailable,
    WindowOpen,
}

impl StartRefusal {
    pub(crate) fn said(self) -> &'static str {
        match self {
            Self::Closed => "The Browser tab is closed.",
            Self::Protected => "The person is using this Browser tab.",
            Self::Loading => "The Browser tab has not finished loading.",
            Self::NotWeb => "The Browser tab has no committed HTTP(S) page.",
            Self::Busy => "The Browser tab has a command in progress.",
            Self::InvalidOwner => "The Browser tab has no exact owner.",
            Self::NotSelected => "That Browser tab is no longer selected.",
            Self::NotReady => "That Browser page isn't ready.",
            Self::Changed => "That Browser page changed before picture in picture could open.",
            Self::DocumentUnavailable => "The Browser page can't be sampled.",
            Self::Unavailable => "The Browser page couldn't be sampled.",
            Self::WindowOpen => "The picture-in-picture window could not open.",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum StopReason {
    WindowClosed,
    TabClosed,
    Navigated,
    Protected,
    Input,
    Loading,
    WrongOwner,
    DocumentClosed,
    SourceFailed,
    ClosedByOwner,
}

impl StopReason {
    pub(crate) fn said(self) -> &'static str {
        match self {
            Self::WindowClosed => "the picture-in-picture window closed",
            Self::TabClosed => "the Browser tab closed",
            Self::Navigated => "the page navigated",
            Self::Protected => "the person took the Browser tab",
            Self::Input => "the page received native input",
            Self::Loading => "the page started loading",
            Self::WrongOwner => "the tab, document or control changed",
            Self::DocumentClosed => "the page's document became unavailable",
            Self::SourceFailed => "the still frames stopped arriving",
            Self::ClosedByOwner => "the picture-in-picture session was closed",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum RejectReason {
    NotJpeg,
    TooLarge,
    BadSize,
    TooManyPixels,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Tick {
    Capture,
    Wait,
    Stop(StopReason),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum FrameDecision {
    Deliver { fingerprint: u64 },
    Unchanged { fingerprint: u64 },
    Rejected(RejectReason),
    Stop(StopReason),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Session {
    owner: Owner,
    document: u64,
    url: String,
    generation: u64,
    inputs: u64,
    window_id: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Ended {
    pub(super) window_id: u64,
    pub(super) reason: StopReason,
    pub(super) at_ms: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Status {
    pub(crate) window_id: u64,
    pub(crate) delivered: u64,
    pub(crate) skipped: u64,
    pub(crate) next_due_ms: u64,
    pub(crate) ended: Option<StopReason>,
}

/// The narrow controller. It holds no page, no window and no task: the caller
/// ticks it with the existing CEF observations, gives it frames, and closes
/// the one window the session names when `stop`/`tick` says so.
#[derive(Debug)]
pub(super) struct Controller {
    session: Session,
    policy: Policy,
    next_due_ms: u64,
    last_fingerprint: Option<u64>,
    delivered: u64,
    skipped: u64,
    errors: u32,
    ended: Option<Ended>,
}

impl Controller {
    /// Start exactly one session for an already eligible tab. This repeats
    /// the ownership rules the existing screenshot path applies, and adds
    /// nothing that could select, focus or reveal the page.
    pub(super) fn begin(
        observation: &Observation,
        window_id: u64,
        policy: Policy,
        now_ms: u64,
    ) -> Result<Self, StartRefusal> {
        if observation.closed {
            return Err(StartRefusal::Closed);
        }
        if observation.protected {
            return Err(StartRefusal::Protected);
        }
        if observation.loading {
            return Err(StartRefusal::Loading);
        }
        if observation.busy {
            return Err(StartRefusal::Busy);
        }
        if !observation.web_page || observation.url.is_empty() {
            return Err(StartRefusal::NotWeb);
        }
        if observation.owner.thread.is_empty() || observation.owner.tab.is_empty() {
            return Err(StartRefusal::InvalidOwner);
        }
        let session = Session {
            owner: observation.owner.clone(),
            document: observation.document,
            url: observation.url.clone(),
            generation: observation.generation,
            inputs: observation.inputs,
            window_id,
        };
        Ok(Self {
            session,
            policy,
            next_due_ms: now_ms,
            last_fingerprint: None,
            delivered: 0,
            skipped: 0,
            errors: 0,
            ended: None,
        })
    }

    pub(super) fn policy(&self) -> &Policy {
        &self.policy
    }

    pub(super) fn set_window_id(&mut self, window_id: u64) {
        self.session.window_id = window_id;
    }

    pub(super) fn delivered(&self) -> u64 {
        self.delivered
    }

    #[cfg(test)]
    pub(super) fn skipped(&self) -> u64 {
        self.skipped
    }

    pub(super) fn ended(&self) -> Option<&Ended> {
        self.ended.as_ref()
    }

    pub(super) fn is_current(&self, observation: &Observation) -> bool {
        self.ended.is_none() && self.changed(observation).is_none()
    }

    pub(super) fn status(&self) -> Status {
        Status {
            window_id: self.session.window_id,
            delivered: self.delivered,
            skipped: self.skipped,
            next_due_ms: self.next_due_ms,
            ended: self.ended.as_ref().map(|ended| ended.reason),
        }
    }

    /// End the session once and name the window the caller owns. Calling it
    /// again keeps the first reason and time, so a late navigation cannot
    /// rewrite the reason a window closed.
    pub(super) fn stop(&mut self, reason: StopReason, now_ms: u64) -> StopReason {
        if let Some(ended) = &self.ended {
            return ended.reason;
        }
        self.ended = Some(Ended {
            window_id: self.session.window_id,
            reason,
            at_ms: now_ms,
        });
        reason
    }

    /// Check the window and page before spending a capture. The caller has
    /// already checked that this is the exact selected tab; this controller
    /// never changes what is selected or shown.
    pub(super) fn tick(
        &mut self,
        observation: &Observation,
        window_open: bool,
        now_ms: u64,
    ) -> Tick {
        if let Some(ended) = &self.ended {
            return Tick::Stop(ended.reason);
        }
        if !window_open {
            return Tick::Stop(self.stop(StopReason::WindowClosed, now_ms));
        }
        if let Some(reason) = self.changed(observation) {
            return Tick::Stop(self.stop(reason, now_ms));
        }
        if observation.busy {
            return Tick::Wait;
        }
        if now_ms < self.next_due_ms {
            return Tick::Wait;
        }
        Tick::Capture
    }

    /// Validate a captured still against the session and the byte/size caps.
    /// Only a changed, valid frame is delivered; unchanged bytes still count
    /// as a successful capture and move the next due time forward.
    pub(super) fn on_frame(&mut self, frame: &Frame, now_ms: u64) -> FrameDecision {
        if let Some(ended) = &self.ended {
            return FrameDecision::Stop(ended.reason);
        }
        if let Some(reason) = self.changed(&frame.observed) {
            return FrameDecision::Stop(self.stop(reason, now_ms));
        }
        if let Some(reason) = reject(frame, &self.policy) {
            self.errors = self.errors.saturating_add(1);
            if self.errors >= self.policy.max_capture_errors {
                return FrameDecision::Stop(self.stop(StopReason::SourceFailed, now_ms));
            }
            self.next_due_ms = now_ms.saturating_add(self.policy.interval_ms);
            return FrameDecision::Rejected(reason);
        }
        self.errors = 0;
        let fingerprint = fingerprint(&frame.jpeg, frame.width, frame.height);
        if self.last_fingerprint == Some(fingerprint) {
            self.skipped = self.skipped.saturating_add(1);
            self.next_due_ms = now_ms.saturating_add(self.policy.idle_interval_ms);
            return FrameDecision::Unchanged { fingerprint };
        }
        self.last_fingerprint = Some(fingerprint);
        self.delivered = self.delivered.saturating_add(1);
        self.next_due_ms = now_ms.saturating_add(self.policy.interval_ms);
        FrameDecision::Deliver { fingerprint }
    }

    /// A failed capture keeps the session alive for a bounded number of tries.
    /// Returns the stop reason once the bound is reached.
    pub(super) fn on_capture_error(&mut self, now_ms: u64) -> Option<StopReason> {
        if let Some(ended) = &self.ended {
            return Some(ended.reason);
        }
        self.errors = self.errors.saturating_add(1);
        if self.errors >= self.policy.max_capture_errors {
            return Some(self.stop(StopReason::SourceFailed, now_ms));
        }
        self.next_due_ms = now_ms.saturating_add(self.policy.interval_ms);
        None
    }

    fn changed(&self, observation: &Observation) -> Option<StopReason> {
        if observation.closed {
            return Some(StopReason::TabClosed);
        }
        if observation.protected {
            return Some(StopReason::Protected);
        }
        if observation.loading {
            return Some(StopReason::Loading);
        }
        if observation.owner != self.session.owner {
            return Some(StopReason::WrongOwner);
        }
        if observation.document != self.session.document || observation.url != self.session.url {
            return Some(StopReason::Navigated);
        }
        if observation.generation != self.session.generation {
            return Some(StopReason::WrongOwner);
        }
        if observation.inputs != self.session.inputs {
            return Some(StopReason::Input);
        }
        None
    }
}

fn reject(frame: &Frame, policy: &Policy) -> Option<RejectReason> {
    if frame.width == 0 || frame.height == 0 {
        return Some(RejectReason::BadSize);
    }
    if frame.width > policy.max_frame_edge || frame.height > policy.max_frame_edge {
        return Some(RejectReason::BadSize);
    }
    let pixels = u64::from(frame.width).saturating_mul(u64::from(frame.height));
    if pixels > policy.max_frame_pixels {
        return Some(RejectReason::TooManyPixels);
    }
    if frame.jpeg.len() > policy.max_frame_bytes {
        return Some(RejectReason::TooLarge);
    }
    if !frame.jpeg.starts_with(&[0xff, 0xd8]) || !frame.jpeg.ends_with(&[0xff, 0xd9]) {
        return Some(RejectReason::NotJpeg);
    }
    None
}

/// FNV-1a over the encoded bytes and both dimensions. It is not a
/// cryptographic hash; it only decides whether the person's window needs a
/// redraw. T3 fingerprints raw pixels with CRC32; this source only has the
/// encoded JPEG.
fn fingerprint(bytes: &[u8], width: u32, height: u32) -> u64 {
    let mut hash = 0xcbf2_9ce4_8422_2325u64;
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    for byte in width.to_le_bytes().into_iter().chain(height.to_le_bytes()) {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

pub(super) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

/// Whether the person's selected ordinary Browser page could open a picture
/// now. This is the menu's disabled state and the automation `route`; it opens
/// no window, selects nothing and takes no keyboard.
#[cfg(target_os = "macos")]
pub(crate) fn precheck(
    thread: &str,
    tab: &str,
    page: &threadbear_web::PanelPage,
    control: &super::TabControl,
) -> Result<(), StartRefusal> {
    let owner = Owner {
        thread: thread.to_owned(),
        tab: tab.to_owned(),
    };
    let observation = cef::observe(&owner, page, control);
    Controller::begin(&observation, 0, Policy::default(), 0).map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn observation() -> Observation {
        Observation {
            owner: Owner {
                thread: "thread-1".to_owned(),
                tab: "tab-a".to_owned(),
            },
            document: 7,
            url: "https://example.test/a".to_owned(),
            generation: 3,
            inputs: 11,
            closed: false,
            protected: false,
            loading: false,
            busy: false,
            web_page: true,
        }
    }

    fn jpeg(body: &[u8]) -> Vec<u8> {
        let mut bytes = vec![0xff, 0xd8];
        bytes.extend_from_slice(body);
        bytes.extend_from_slice(&[0xff, 0xd9]);
        bytes
    }

    fn frame(observed: &Observation, body: &[u8]) -> Frame {
        Frame {
            jpeg: jpeg(body),
            width: 480,
            height: 320,
            quality: JPEG_QUALITY,
            observed: observed.clone(),
        }
    }

    fn controller() -> Controller {
        Controller::begin(&observation(), 42, Policy::default(), 0)
            .expect("the fixture observation is eligible")
    }

    #[test]
    fn start_refuses_a_closed_protected_loading_or_non_web_tab() {
        let mut closed = observation();
        closed.closed = true;
        assert_eq!(
            Controller::begin(&closed, 1, Policy::default(), 0).unwrap_err(),
            StartRefusal::Closed
        );
        let mut protected = observation();
        protected.protected = true;
        assert_eq!(
            Controller::begin(&protected, 1, Policy::default(), 0).unwrap_err(),
            StartRefusal::Protected
        );
        let mut loading = observation();
        loading.loading = true;
        assert_eq!(
            Controller::begin(&loading, 1, Policy::default(), 0).unwrap_err(),
            StartRefusal::Loading
        );
        let mut busy = observation();
        busy.busy = true;
        assert_eq!(
            Controller::begin(&busy, 1, Policy::default(), 0).unwrap_err(),
            StartRefusal::Busy
        );
        let mut plain = observation();
        plain.web_page = false;
        assert_eq!(
            Controller::begin(&plain, 1, Policy::default(), 0).unwrap_err(),
            StartRefusal::NotWeb
        );
        let mut ownerless = observation();
        ownerless.owner.tab.clear();
        assert_eq!(
            Controller::begin(&ownerless, 1, Policy::default(), 0).unwrap_err(),
            StartRefusal::InvalidOwner
        );
    }

    #[test]
    fn the_first_frame_is_delivered_and_unchanged_bytes_are_skipped() {
        let mut controller = controller();
        match controller.on_frame(&frame(&observation(), b"first"), 0) {
            FrameDecision::Deliver { .. } => {}
            other => panic!("expected the first frame to be delivered, got {other:?}"),
        }
        assert_eq!(controller.delivered(), 1);
        assert_eq!(controller.skipped(), 0);
        match controller.on_frame(&frame(&observation(), b"first"), 250) {
            FrameDecision::Unchanged { .. } => {}
            other => panic!("expected the same frame to be skipped, got {other:?}"),
        }
        assert_eq!(controller.delivered(), 1);
        assert_eq!(controller.skipped(), 1);
        match controller.on_frame(&frame(&observation(), b"second"), 500) {
            FrameDecision::Deliver { .. } => {}
            other => panic!("expected changed bytes to be delivered, got {other:?}"),
        }
        assert_eq!(controller.delivered(), 2);
    }

    #[test]
    fn unchanged_frames_back_off_to_one_fps_and_a_change_returns() {
        let mut controller = controller();
        let still = frame(&observation(), b"still");
        assert!(matches!(
            controller.on_frame(&still, 0),
            FrameDecision::Deliver { .. }
        ));
        assert_eq!(controller.tick(&observation(), true, 250), Tick::Capture);
        assert!(matches!(
            controller.on_frame(&still, 250),
            FrameDecision::Unchanged { .. }
        ));
        assert_eq!(controller.tick(&observation(), true, 500), Tick::Wait);
        assert_eq!(controller.tick(&observation(), true, 1_250), Tick::Capture);
        let moved = frame(&observation(), b"moved");
        assert!(matches!(
            controller.on_frame(&moved, 1_250),
            FrameDecision::Deliver { .. }
        ));
        assert_eq!(controller.tick(&observation(), true, 1_500), Tick::Capture);
    }

    #[test]
    fn capture_waits_for_the_interval_and_returns_immediately_at_first() {
        let mut controller = controller();
        assert_eq!(controller.tick(&observation(), true, 0), Tick::Capture);
        let _ = controller.on_frame(&frame(&observation(), b"first"), 0);
        assert_eq!(controller.tick(&observation(), true, 1), Tick::Wait);
        assert_eq!(controller.tick(&observation(), true, 250), Tick::Capture);
    }

    #[test]
    fn a_closed_window_stops_and_names_the_window_to_close() {
        let mut controller = controller();
        assert_eq!(
            controller.tick(&observation(), false, 0),
            Tick::Stop(StopReason::WindowClosed)
        );
        let ended = controller.ended().expect("the session ended");
        assert_eq!(ended.window_id, 42);
        assert_eq!(ended.reason, StopReason::WindowClosed);
        assert_eq!(ended.at_ms, 0);
        assert_eq!(
            controller.tick(&observation(), true, 10),
            Tick::Stop(StopReason::WindowClosed)
        );
    }

    #[test]
    fn navigation_close_protection_input_and_loading_stop_without_touching_the_page() {
        let cases: [(fn(&mut Observation), StopReason); 5] = [
            (|obs| obs.document = 8, StopReason::Navigated),
            (
                |obs| obs.url = "https://example.test/b".to_owned(),
                StopReason::Navigated,
            ),
            (|obs| obs.generation = 4, StopReason::WrongOwner),
            (|obs| obs.inputs = 12, StopReason::Input),
            (|obs| obs.closed = true, StopReason::TabClosed),
        ];
        for (change, expected) in cases {
            let mut controller = controller();
            let mut next = observation();
            change(&mut next);
            assert_eq!(
                controller.tick(&next, true, 0),
                Tick::Stop(expected),
                "expected {expected:?}"
            );
        }
        let mut protected = controller();
        let mut next = observation();
        next.protected = true;
        assert_eq!(
            protected.tick(&next, true, 0),
            Tick::Stop(StopReason::Protected)
        );
        let mut loading = controller();
        let mut next = observation();
        next.loading = true;
        assert_eq!(
            loading.tick(&next, true, 0),
            Tick::Stop(StopReason::Loading)
        );
    }

    #[test]
    fn a_busy_tab_waits_without_stopping_or_reading() {
        let mut controller = controller();
        let mut next = observation();
        next.busy = true;
        assert_eq!(controller.tick(&next, true, 0), Tick::Wait);
        assert!(controller.ended().is_none());
    }

    #[test]
    fn frames_for_another_tab_or_document_stop_the_session() {
        let mut wrong_owner = controller();
        let mut next = observation();
        next.owner.tab = "tab-b".to_owned();
        assert_eq!(
            wrong_owner.on_frame(&frame(&next, b"other"), 0),
            FrameDecision::Stop(StopReason::WrongOwner)
        );
        let mut navigated = controller();
        let mut next = observation();
        next.document = 99;
        assert_eq!(
            navigated.on_frame(&frame(&next, b"other"), 0),
            FrameDecision::Stop(StopReason::Navigated)
        );
    }

    #[test]
    fn bad_frames_are_rejected_without_delivery_and_the_next_try_is_bounded() {
        let mut controller = controller();
        let mut not_jpeg = frame(&observation(), b"body");
        not_jpeg.jpeg = b"not a jpeg".to_vec();
        assert_eq!(
            controller.on_frame(&not_jpeg, 10),
            FrameDecision::Rejected(RejectReason::NotJpeg)
        );
        assert_eq!(controller.delivered(), 0);
        let mut too_large = frame(&observation(), b"body");
        too_large.jpeg = vec![0xff, 0xd8];
        too_large.jpeg.resize(MAX_FRAME_BYTES + 1, 0);
        too_large.jpeg.extend_from_slice(&[0xff, 0xd9]);
        assert_eq!(
            controller.on_frame(&too_large, 20),
            FrameDecision::Rejected(RejectReason::TooLarge)
        );
        let mut bad_size = frame(&observation(), b"body");
        bad_size.width = 0;
        assert_eq!(
            controller.on_frame(&bad_size, 30),
            FrameDecision::Rejected(RejectReason::BadSize)
        );
        assert_eq!(controller.tick(&observation(), true, 30), Tick::Wait);
        assert_eq!(controller.tick(&observation(), true, 280), Tick::Capture);
    }

    #[test]
    fn repeated_capture_errors_stop_after_the_bound() {
        let policy = Policy::default().with_max_capture_errors(2);
        let mut controller = Controller::begin(&observation(), 7, policy, 0).unwrap();
        assert_eq!(controller.on_capture_error(10), None);
        assert_eq!(
            controller.on_capture_error(20),
            Some(StopReason::SourceFailed)
        );
        assert_eq!(
            controller.ended().map(|ended| ended.reason),
            Some(StopReason::SourceFailed)
        );
    }

    #[test]
    fn the_policy_cannot_go_faster_than_t3s_twelve_fps_or_past_its_caps() {
        let fast = Policy::default().with_interval_ms(1);
        assert_eq!(fast.interval_ms(), MIN_INTERVAL_MS);
        let slow = Policy::default().with_interval_ms(u64::MAX);
        assert_eq!(slow.interval_ms(), MAX_INTERVAL_MS);
        assert_eq!(Policy::default().jpeg_quality(), 70);
        let loud = Policy::default().with_jpeg_quality(0);
        assert_eq!(loud.jpeg_quality(), 1);
        let quiet = Policy::default().with_jpeg_quality(255);
        assert_eq!(quiet.jpeg_quality(), JPEG_QUALITY);
        let huge = Policy::default().with_max_frame_bytes(usize::MAX);
        assert_eq!(huge.max_frame_bytes(), MAX_FRAME_BYTES);
        assert_eq!(Policy::default().max_frame_bytes, MAX_FRAME_BYTES);
        assert_eq!(Policy::default().max_frame_edge, MAX_FRAME_EDGE);
        assert_eq!(Policy::default().max_frame_pixels, MAX_FRAME_PIXELS);
    }

    #[test]
    fn picture_in_picture_content_keeps_the_area_and_minimum_size() {
        assert_eq!(fit_content_size((480.0, 320.0), 1.5), (480.0, 320.0));
        let (square, square_height) = fit_content_size((480.0, 320.0), 1.0);
        assert!((square - square_height).abs() <= 1.0);
        assert!((square * square_height - 480.0 * 320.0).abs() < 1_000.0);
        let (wide, wide_height) = fit_content_size((100.0, 100.0), 4.0);
        assert!(wide >= PIP_MIN_WIDTH);
        assert!(wide_height >= PIP_MIN_HEIGHT);
        let (extreme_width, extreme_height) = fit_content_size((480.0, 320.0), 1.0 / 8192.0);
        assert!(extreme_width <= PIP_MAX_EDGE);
        assert!(extreme_height <= PIP_MAX_EDGE);
        assert_eq!(fit_content_size((100.0, 100.0), f32::NAN), (100.0, 100.0));
        assert_eq!(fit_content_size((100.0, 100.0), 0.0), (100.0, 100.0));
    }

    #[test]
    fn stop_is_idempotent_and_keeps_the_first_reason_and_time() {
        let mut controller = controller();
        assert_eq!(
            controller.stop(StopReason::Protected, 10),
            StopReason::Protected
        );
        assert_eq!(
            controller.stop(StopReason::TabClosed, 20),
            StopReason::Protected
        );
        let ended = controller.ended().expect("the session ended");
        assert_eq!(ended.reason, StopReason::Protected);
        assert_eq!(ended.at_ms, 10);
        assert_eq!(controller.status().ended, Some(StopReason::Protected));
    }
}

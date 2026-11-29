// One page's exact file-input witness, from the passive DevTools event that
// Blink emits before it asks the browser for a file chooser.
//
// CEF's `DialogHandler::on_file_dialog` carries only a mode and a callback: no
// frame or element identity. Chromium's `Page.fileChooserOpened` event does
// carry the browser-owned `frameId` and `backendNodeId`, but only when
// `Page.enable(enableFileChooserOpenedEvent:true)` is set. This state keeps
// one bounded expectation for one `file_offer`, accepts exactly one matching
// event, and otherwise fails closed. It never selects, reads or writes a file.
#![cfg(target_os = "macos")]

use super::live_files::NativeChooserMode;
use super::prompts::DocumentId;
use serde_json::Value;
use std::time::Instant;

/// What the renderer said immediately before the native chooser.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Seen {
    frame: String,
    backend: i64,
    mode: NativeChooserMode,
}

/// What the typed command independently resolved from the exact viewport
/// point, before the click.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Expected {
    frame: String,
    backend: i64,
    mode: NativeChooserMode,
    document: DocumentId,
    deadline: Instant,
}

/// The only answers an admission may take.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Decision {
    /// No probe has ever been armed on this page: the ordinary path, used by
    /// the state-machine tests and by an unarmed agent dialog.
    Unarmed,
    /// The exact event has arrived. The expectation is consumed now.
    Exact,
    /// The callback arrived before its exact event. This is a race or a
    /// lost event, not a permission; the caller cancels it.
    Missing,
    /// This page already consumed or disarmed its one probe. A later callback
    /// is not ours; cancel it without disturbing an offer that already exists.
    Spent,
    /// A stale, ambiguous or mismatched armed probe. Cancel and disarm.
    Invalid,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Observation {
    Ignored,
    Exact,
    Invalid,
}

/// Static, bounded states for the one request on this page. None of these
/// names carries a URL, path, mode, frame, node, or page identity.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum EventState {
    None,
    Armed,
    Seen,
    Mismatch,
    NoArrival,
}

impl EventState {
    pub(super) const fn name(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Armed => "armed",
            Self::Seen => "seen",
            Self::Mismatch => "mismatch",
            Self::NoArrival => "no_arrival",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum CallbackState {
    None,
    Seen,
    Person,
    NonUpload,
    NoCallback,
}

impl CallbackState {
    pub(super) const fn name(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Seen => "seen",
            Self::Person => "person",
            Self::NonUpload => "non_upload",
            Self::NoCallback => "no_callback",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum DecisionState {
    None,
    Unarmed,
    Missing,
    Spent,
    Invalid,
    Exact,
}

impl DecisionState {
    pub(super) const fn name(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Unarmed => "unarmed",
            Self::Missing => "missing",
            Self::Spent => "spent",
            Self::Invalid => "invalid",
            Self::Exact => "exact",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum SlotState {
    None,
    Rejected,
    Admitted,
}

impl SlotState {
    pub(super) const fn name(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Rejected => "rejected",
            Self::Admitted => "admitted",
        }
    }
}

/// One request's observation. `arm` resets it; nothing accumulates across
/// requests.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct State {
    pub(super) event: Option<EventState>,
    pub(super) callback: Option<CallbackState>,
    pub(super) decision: Option<DecisionState>,
    pub(super) slot: Option<SlotState>,
}

impl State {
    pub(super) fn names(self) -> [&'static str; 4] {
        [
            self.event.unwrap_or(EventState::None).name(),
            self.callback.unwrap_or(CallbackState::None).name(),
            self.decision.unwrap_or(DecisionState::None).name(),
            self.slot.unwrap_or(SlotState::None).name(),
        ]
    }
}

#[derive(Default)]
pub(super) struct Probe {
    required: bool,
    invalid: bool,
    expected: Option<Expected>,
    seen: Option<Seen>,
    state: State,
}

impl Probe {
    /// Arms exactly one expectation. A later arm replaces a consumed or
    /// disarmed one; no callback is held by this state.
    pub(super) fn arm(
        &mut self,
        frame: &str,
        backend: i64,
        mode: NativeChooserMode,
        document: DocumentId,
        deadline: Instant,
    ) -> Result<(), ()> {
        if !matches!(
            mode,
            NativeChooserMode::Open | NativeChooserMode::OpenMultiple
        ) || frame.is_empty()
            || backend <= 0
            || Instant::now() >= deadline
        {
            return Err(());
        }
        self.required = true;
        self.invalid = false;
        self.state = State {
            event: Some(EventState::Armed),
            callback: self.state.callback,
            decision: self.state.decision,
            slot: None,
        };
        self.expected = Some(Expected {
            frame: frame.to_owned(),
            backend,
            mode,
            document,
            deadline,
        });
        self.seen = None;
        Ok(())
    }

    /// Records the one passive event. A missing frame/node, a sibling input,
    /// a second event, a stale deadline or a different mode all poison the
    /// probe rather than being skipped.
    pub(super) fn observe(&mut self, params: &Value, now: Instant) -> Observation {
        if !self.required {
            return Observation::Ignored;
        }
        // A consumed or disarmed probe has no expectation to answer. A later
        // chooser on the page must not disturb the offer that already exists.
        let Some(expected) = self.expected.clone() else {
            return Observation::Ignored;
        };
        if self.invalid {
            return Observation::Invalid;
        }
        if now >= expected.deadline || self.seen.is_some() {
            self.invalid = true;
            self.state.event = Some(EventState::Mismatch);
            return Observation::Invalid;
        }
        let (Some(frame), Some(backend), Some(mode)) = (
            params["frameId"].as_str(),
            params["backendNodeId"].as_i64(),
            params["mode"].as_str(),
        ) else {
            self.invalid = true;
            self.state.event = Some(EventState::Mismatch);
            return Observation::Invalid;
        };
        let Some(mode) = mode_of(mode) else {
            self.invalid = true;
            self.state.event = Some(EventState::Mismatch);
            return Observation::Invalid;
        };
        if frame != expected.frame || backend != expected.backend || mode != expected.mode {
            self.invalid = true;
            self.state.event = Some(EventState::Mismatch);
            return Observation::Invalid;
        }
        self.seen = Some(Seen {
            frame: frame.to_owned(),
            backend,
            mode,
        });
        self.state.event = Some(EventState::Seen);
        Observation::Exact
    }

    /// Consumes the expectation only when the one exact event is present for
    /// this mode, document and deadline. Every other answer is fail-closed.
    pub(super) fn decide(
        &mut self,
        mode: NativeChooserMode,
        document: DocumentId,
        now: Instant,
    ) -> Decision {
        if !self.required {
            self.state.decision = Some(DecisionState::Unarmed);
            return Decision::Unarmed;
        }
        if self.state.slot.is_some() {
            return Decision::Spent;
        }
        let Some(expected) = self.expected.clone() else {
            self.state.decision = Some(DecisionState::Spent);
            return Decision::Spent;
        };
        if self.invalid {
            self.state.decision = Some(DecisionState::Invalid);
            return Decision::Invalid;
        }
        if now >= expected.deadline || expected.mode != mode || expected.document != document {
            self.invalid = true;
            self.state.decision = Some(DecisionState::Invalid);
            return Decision::Invalid;
        }
        let Some(seen) = self.seen.clone() else {
            self.state.decision = Some(DecisionState::Missing);
            return Decision::Missing;
        };
        if seen.frame != expected.frame || seen.backend != expected.backend || seen.mode != mode {
            self.invalid = true;
            self.state.decision = Some(DecisionState::Invalid);
            return Decision::Invalid;
        }
        self.expected = None;
        self.seen = None;
        self.state.decision = Some(DecisionState::Exact);
        Decision::Exact
    }

    /// Drops one unconsumed expectation and leaves the page fail-closed for
    /// any later agent chooser. It never re-arms itself.
    pub(super) fn disarm(&mut self) {
        self.expected = None;
        self.seen = None;
        if self.required {
            self.invalid = true;
            if self.state.event == Some(EventState::Armed) {
                self.state.event = Some(EventState::NoArrival);
            }
        }
    }

    /// One native CEF `OnFileDialog` arrived. Only static class names are
    /// recorded; the mode's contents and callback identity are not.
    pub(super) fn callback(&mut self, owner_person: bool, upload: bool, callback: bool) {
        if self.state.slot.is_some() {
            return;
        }
        self.state.callback = Some(if !callback {
            CallbackState::NoCallback
        } else if owner_person {
            CallbackState::Person
        } else if !upload {
            CallbackState::NonUpload
        } else {
            CallbackState::Seen
        });
    }

    /// The slot answer after an exact decision.
    pub(super) fn slot(&mut self, rejected: bool) {
        self.state.slot = Some(if rejected {
            SlotState::Rejected
        } else {
            SlotState::Admitted
        });
    }

    pub(super) fn state(&self) -> State {
        self.state
    }

    /// Starts a new typed request with a blank observation. It never changes
    /// the armed expectation or any admission decision.
    pub(super) fn reset_state(&mut self) {
        self.state = State::default();
    }
}

fn mode_of(mode: &str) -> Option<NativeChooserMode> {
    match mode {
        "selectSingle" => Some(NativeChooserMode::Open),
        "selectMultiple" => Some(NativeChooserMode::OpenMultiple),
        _ => None,
    }
}

#[cfg(test)]
#[allow(
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "tests: a panic is the test's failure, with the line"
)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::time::Duration;

    fn armed_probe(document: u64) -> Probe {
        let mut probe = Probe::default();
        probe
            .arm(
                "frame-1",
                7,
                NativeChooserMode::OpenMultiple,
                DocumentId::new(document),
                Instant::now() + Duration::from_secs(10),
            )
            .unwrap();
        probe
    }

    fn event(frame: &str, backend: i64, mode: &str) -> Value {
        json!({"frameId": frame, "backendNodeId": backend, "mode": mode})
    }

    #[test]
    fn one_exact_event_is_consumed_once() {
        let mut probe = armed_probe(1);
        assert_eq!(
            probe.observe(&event("frame-1", 7, "selectMultiple"), Instant::now()),
            Observation::Exact
        );
        assert_eq!(
            probe.decide(
                NativeChooserMode::OpenMultiple,
                DocumentId::new(1),
                Instant::now()
            ),
            Decision::Exact
        );
        assert_eq!(
            probe.decide(
                NativeChooserMode::OpenMultiple,
                DocumentId::new(1),
                Instant::now()
            ),
            Decision::Spent
        );
    }

    #[test]
    fn one_request_observation_names_are_static_and_reset_on_arm() {
        let mut probe = armed_probe(1);
        assert_eq!(probe.state().names(), ["armed", "none", "none", "none"]);
        probe.callback(false, true, true);
        assert_eq!(probe.state().names(), ["armed", "seen", "none", "none"]);
        assert_eq!(
            probe.observe(&event("frame-1", 7, "selectMultiple"), Instant::now()),
            Observation::Exact
        );
        assert_eq!(probe.state().names(), ["seen", "seen", "none", "none"]);
        assert_eq!(
            probe.decide(
                NativeChooserMode::OpenMultiple,
                DocumentId::new(1),
                Instant::now()
            ),
            Decision::Exact
        );
        probe.slot(false);
        assert_eq!(probe.state().names(), ["seen", "seen", "exact", "admitted"]);

        let mut next = armed_probe(1);
        assert_eq!(next.state().names(), ["armed", "none", "none", "none"]);
        next.reset_state();
        assert_eq!(next.state().names(), ["none", "none", "none", "none"]);
    }

    #[test]
    fn callback_classes_are_static_cef_rejections() {
        let mut person = armed_probe(1);
        person.callback(true, true, true);
        assert_eq!(person.state().names(), ["armed", "person", "none", "none"]);

        let mut non_upload = armed_probe(1);
        non_upload.callback(false, false, true);
        assert_eq!(
            non_upload.state().names(),
            ["armed", "non_upload", "none", "none"]
        );

        let mut no_callback = armed_probe(1);
        no_callback.callback(false, true, false);
        assert_eq!(
            no_callback.state().names(),
            ["armed", "no_callback", "none", "none"]
        );
    }

    #[test]
    fn callback_first_and_mismatch_have_distinct_static_observations() {
        let mut missing = armed_probe(1);
        missing.callback(false, true, true);
        assert_eq!(
            missing.decide(
                NativeChooserMode::OpenMultiple,
                DocumentId::new(1),
                Instant::now()
            ),
            Decision::Missing
        );
        missing.disarm();
        assert_eq!(
            missing.state().names(),
            ["no_arrival", "seen", "missing", "none"]
        );

        let mut mismatch = armed_probe(1);
        assert_eq!(
            mismatch.observe(&event("frame-1", 8, "selectMultiple"), Instant::now()),
            Observation::Invalid
        );
        assert_eq!(
            mismatch.state().names(),
            ["mismatch", "none", "none", "none"]
        );
    }

    #[test]
    fn a_callback_before_the_event_is_missing_not_permission() {
        let mut probe = armed_probe(1);
        assert_eq!(
            probe.decide(
                NativeChooserMode::OpenMultiple,
                DocumentId::new(1),
                Instant::now()
            ),
            Decision::Missing
        );
    }

    #[test]
    fn a_sibling_node_or_frame_is_not_the_exact_input() {
        let mut probe = armed_probe(1);
        assert_eq!(
            probe.observe(&event("frame-1", 8, "selectMultiple"), Instant::now()),
            Observation::Invalid
        );
        assert_eq!(
            probe.decide(
                NativeChooserMode::OpenMultiple,
                DocumentId::new(1),
                Instant::now()
            ),
            Decision::Invalid
        );

        let mut probe = armed_probe(1);
        assert_eq!(
            probe.observe(&event("frame-2", 7, "selectMultiple"), Instant::now()),
            Observation::Invalid
        );
    }

    #[test]
    fn a_second_event_poisons_the_probe() {
        let mut probe = armed_probe(1);
        assert_eq!(
            probe.observe(&event("frame-1", 7, "selectMultiple"), Instant::now()),
            Observation::Exact
        );
        assert_eq!(
            probe.observe(&event("frame-1", 7, "selectMultiple"), Instant::now()),
            Observation::Invalid
        );
        assert_eq!(
            probe.decide(
                NativeChooserMode::OpenMultiple,
                DocumentId::new(1),
                Instant::now()
            ),
            Decision::Invalid
        );
    }

    #[test]
    fn mode_and_document_must_match_at_decision_time() {
        let mut probe = armed_probe(1);
        assert_eq!(
            probe.observe(&event("frame-1", 7, "selectMultiple"), Instant::now()),
            Observation::Exact
        );
        assert_eq!(
            probe.decide(NativeChooserMode::Open, DocumentId::new(1), Instant::now()),
            Decision::Invalid
        );

        let mut probe = armed_probe(1);
        assert_eq!(
            probe.observe(&event("frame-1", 7, "selectMultiple"), Instant::now()),
            Observation::Exact
        );
        assert_eq!(
            probe.decide(
                NativeChooserMode::OpenMultiple,
                DocumentId::new(2),
                Instant::now()
            ),
            Decision::Invalid
        );
    }

    #[test]
    fn missing_backend_or_a_late_event_is_invalid() {
        let mut probe = armed_probe(1);
        assert_eq!(
            probe.observe(
                &json!({"frameId":"frame-1","mode":"selectMultiple"}),
                Instant::now()
            ),
            Observation::Invalid
        );

        let mut probe = Probe::default();
        probe
            .arm(
                "frame-1",
                7,
                NativeChooserMode::OpenMultiple,
                DocumentId::new(1),
                Instant::now() + Duration::from_secs(1),
            )
            .unwrap();
        assert_eq!(
            probe.observe(
                &event("frame-1", 7, "selectMultiple"),
                Instant::now() + Duration::from_secs(2)
            ),
            Observation::Invalid
        );
    }

    #[test]
    fn disarm_leaves_a_required_probe_fail_closed() {
        let mut probe = armed_probe(1);
        probe.disarm();
        assert_eq!(
            probe.observe(&event("frame-1", 7, "selectMultiple"), Instant::now()),
            Observation::Ignored
        );
        assert_eq!(
            probe.decide(
                NativeChooserMode::OpenMultiple,
                DocumentId::new(1),
                Instant::now()
            ),
            Decision::Spent
        );
    }

    #[test]
    fn an_unarmed_page_keeps_the_ordinary_path() {
        let mut probe = Probe::default();
        assert_eq!(
            probe.decide(NativeChooserMode::Open, DocumentId::new(1), Instant::now()),
            Decision::Unarmed
        );
        assert_eq!(
            probe.observe(&event("frame-1", 7, "selectSingle"), Instant::now()),
            Observation::Ignored
        );
    }
}

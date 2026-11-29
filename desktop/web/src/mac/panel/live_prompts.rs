use super::prompts::{
    AnswerOutcome, AnswerRefusal, CancelCause, DocumentId, Limits, OpenOutcome, PageId,
    PromptAnswer, PromptKind, PromptOutcome, Prompts, RequestId,
};
use cef::{CefString, ImplJsdialogCallback, JsdialogCallback};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

pub(super) const TIMEOUT: Duration = Duration::from_secs(90);
static NEXT_PAGE: AtomicU64 = AtomicU64::new(1);

pub(super) struct LivePrompts {
    state: Prompts,
    callback: Option<(RequestId, JsdialogCallback)>,
}

pub(super) struct Callback(JsdialogCallback, PromptAnswer);

impl Callback {
    pub(super) fn deliver(self) {
        let (accepted, text) = self.1.cef_result();
        let text = text.map(CefString::from);
        self.0.cont(accepted, text.as_ref());
    }
}

impl LivePrompts {
    pub(super) fn new() -> Self {
        let page = PageId::new(NEXT_PAGE.fetch_add(1, Ordering::Relaxed));
        let state = Prompts::new(
            page,
            DocumentId::new(0),
            Limits {
                dialog_ttl: TIMEOUT,
                before_unload_ttl: TIMEOUT,
                ..Limits::default()
            },
        );
        Self {
            state,
            callback: None,
        }
    }

    pub(super) fn open(
        &mut self,
        kind: PromptKind,
        origin: Option<&str>,
        callback: JsdialogCallback,
    ) -> bool {
        let OpenOutcome::Opened(view) = self.state.open(kind, origin, "", "", Instant::now())
        else {
            return false;
        };
        self.callback = Some((view.id, callback));
        true
    }

    pub(super) fn pending(&self) -> Option<Value> {
        let view = self.state.pending().into_iter().next()?;
        let kind = match view.kind {
            PromptKind::Alert => "alert",
            PromptKind::Confirm => "confirm",
            PromptKind::Prompt => "prompt",
            PromptKind::BeforeUnload => "before_unload",
        };
        Some(json!({"id":wire_id(view.id),"kind":kind,"origin":view.origin}))
    }

    pub(super) fn answer(
        &mut self,
        id: &str,
        accepted: bool,
        text: Option<String>,
    ) -> Option<(Callback, bool)> {
        let view = self
            .state
            .pending()
            .into_iter()
            .find(|v| wire_id(v.id) == id)?;
        let answer = match (view.kind, text) {
            (PromptKind::Alert, None) if accepted => PromptAnswer::Alert,
            (PromptKind::Confirm, None) => PromptAnswer::Confirm(accepted),
            (PromptKind::BeforeUnload, None) => PromptAnswer::BeforeUnload { leave: accepted },
            (PromptKind::Prompt, text) => PromptAnswer::Prompt {
                accepted,
                text: text.unwrap_or_default(),
            },
            _ => return None,
        };
        match self.state.answer(view.id, answer, Instant::now()) {
            AnswerOutcome::Answered(answer) => {
                let (_, callback) = self.callback.take()?;
                Some((Callback(callback, answer), true))
            }
            AnswerOutcome::Refused(AnswerRefusal::Expired { kind, .. }) => {
                let (_, callback) = self.callback.take()?;
                Some((Callback(callback, kind.dismissed()), false))
            }
            _ => None,
        }
    }

    pub(super) fn expire(&mut self) -> Option<Callback> {
        let outcomes = self.state.expire(Instant::now());
        self.settle(outcomes)
    }

    pub(super) fn dismiss(&mut self) -> Option<Callback> {
        let outcomes = self.state.cancel_all(CancelCause::Interrupted);
        self.settle(outcomes)
    }

    pub(super) fn reset(&mut self, cause: CancelCause) {
        self.state.cancel_all(cause);
        // Called by the native reset callback, where Chromium has cancelled
        // the dialog. Its callback cannot be delivered again.
        self.callback = None;
    }

    pub(super) fn changed(&mut self) -> Option<Callback> {
        let outcomes = self.state.document_changed();
        self.settle(outcomes)
    }

    pub(super) fn close(&mut self) -> Option<Callback> {
        let outcomes = self.state.page_closed();
        self.settle(outcomes)
    }

    fn settle(&mut self, outcomes: Vec<PromptOutcome>) -> Option<Callback> {
        let outcome = outcomes.into_iter().next()?;
        let (_, callback) = self.callback.take()?;
        Some(Callback(callback, outcome.answer()))
    }
}

fn wire_id(id: RequestId) -> String {
    format!(
        "dialog-{}-{}-{}",
        id.page().get(),
        id.document().get(),
        id.serial()
    )
}

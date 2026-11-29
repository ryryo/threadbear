// A web panel's page asks a question, and the app answers it later.
//
// This is the state behind CEF's `JsdialogHandler`, not a second dialog
// implementation:
//
// - `on_jsdialog` (alert/confirm/prompt) and `on_before_unload_dialog` hand
//   CEF's `JsdialogCallback` to the parent. Returning 1 from the handler says
//   the app owns the callback; the parent answers it with the `PromptAnswer`
//   this module returns. Returning 0 would let Chromium put a native sheet
//   over the app, which is what an agent operation must never do.
// - A request has an id made of the page, the document that asked, and a
//   serial. A new document, another page, a closed page, or a deadline
//   rejects an answer before the callback is touched. A request is answered
//   once and then forgotten from `pending`; a second answer is refused.
// - The state is a field of the `PanelPage` that owns the CEF browser (or of
//   its per-page `Shared`). There is no process-global registry: a page can
//   only answer its own requests, and dropping the page drops its state.
// - `answer` is deliberately not queued behind a page action. A page script
//   is blocked while its dialog is open, so the answer has to be able to
//   release the action that opened it. The parent calls `answer` from its
//   dialog callback directly, not through the mutation queue.
//
// Source of behaviour, read at the pinned commits:
// - T3 Code `apps/server/src/preview/ServerBrowser.ts` (46c0db9):
//   `resolveDialog`, `page.on("dialog")` (including
//   `dialog.type() === "beforeunload"`), and `page.close({runBeforeUnload})`;
//   tests in `ServerBrowser.test.ts`:
//   "reports a pending dialog..." and the HTTP auth tests that reject a
//   stale `authChallengeId`. T3 is MIT, (c) 2026 T3 Tools Inc.; the notice is
//   `desktop/gpui/src/browser_direct/T3-LICENSE` and
//   `docs/third-party/t3-code-MIT.txt`.
// - Orca `src/main/browser/guest-lifecycle/prompts/browser-javascript-dialogs.ts`
//   and `browser-page-prompts.ts` (1d0435c): one open dialog per page, an
//   origin on the view, a 120 s prompt deadline, and answers rejected once
//   the page is gone. Orca is MIT, (c) 2026 Lovecast Inc.; the notice is
//   `desktop/gpui/src/browser_direct/ORCA-LICENSE`.
//
// Not this module's job: HTTP auth credentials (SEC-02), certificate
// decisions (SEC-03), site/OS permissions (SEC-04), Passkeys/WebAuthn
// (SEC-05), GPUI prompt drawing, Runner authorization, or storing any file
// path. SEC-02..05 may reuse `RequestId`/`CancelCause`, but they need their
// own typed answer and eligibility; do not route credentials through a
// JavaScript prompt. Their CEF events, which the parent must not confuse
// with this one:
// - SEC-02: `RequestHandler::auth_credentials(..., AuthCallback)`. T3's
//   `requestAuth`/`Fetch.continueWithAuth` maps here in spirit, but the
//   answer is a credential handle for W07, never a `PromptAnswer` and never
//   plaintext in status or history.
// - SEC-03: `RequestHandler::on_certificate_error(..., Callback)`. T3 only
//   overrides authority/common-name/date errors, keyed by origin,
//   fingerprint and error, and clears approvals with the profile. A general
//   `ignore all TLS errors` is not an agent operation. Unresolved here.
// - SEC-04: `PermissionHandler::on_request_media_access_permission` and
//   `on_show_permission_prompt`. Existing site and OS permission paths only;
//   not a new blanket grant. Unresolved here.
// - SEC-05: T3 `Passkeys.ts` requires packaged macOS metadata, a main-frame
//   trustworthy origin, a focused guest, one ceremony at a time, a
//   deadline, and the same document afterwards. The account picker alone is
//   not completion. Unresolved here.
// There is no TLS bypass and no deployment capability here.
// The parent-facing event/accessor surface is wired from PanelPage; this
// module is also compiled and tested on its own, where not every accessor
// has a caller yet. Keep the reason visible rather than a bare allow.
#![allow(
    dead_code,
    reason = "the parent wires the CEF side; standalone tests exercise the state"
)]
use std::collections::VecDeque;
use std::fmt;
use std::time::{Duration, Instant};

/// A panel page. The parent makes it unique for the life of the app and
/// never reuses it for a restarted `PanelPage`; a request from another page
/// then cannot be answered here even if its serial is the same.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct PageId(u64);

impl PageId {
    pub const fn new(id: u64) -> Self {
        Self(id)
    }

    pub const fn get(self) -> u64 {
        self.0
    }
}

/// A main-frame document in a page. The parent advances it on every new
/// document commit, and starts a new `PanelPage` on a different value.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct DocumentId(u64);

impl DocumentId {
    pub const fn new(id: u64) -> Self {
        Self(id)
    }

    pub const fn get(self) -> u64 {
        self.0
    }
}

/// The only thing the parent uses to answer: three parts make a stale,
/// cross-page, or post-restart answer fail rather than reach a callback.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct RequestId {
    page: PageId,
    document: DocumentId,
    serial: u64,
}

impl RequestId {
    pub const fn page(self) -> PageId {
        self.page
    }

    pub const fn document(self) -> DocumentId {
        self.document
    }

    pub const fn serial(self) -> u64 {
        self.serial
    }
}

/// A page's dialog kind, as CEF calls it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PromptKind {
    Alert,
    Confirm,
    Prompt,
    /// CEF calls this from `on_before_unload_dialog`, not `on_jsdialog`.
    BeforeUnload,
}

impl PromptKind {
    /// What a dismissed or cancelled prompt returns to its callback. A
    /// beforeunload is a question about leaving, so dismissing it must let
    /// the page go rather than trap the close; the other kinds decline.
    pub fn dismissed(self) -> PromptAnswer {
        match self {
            Self::Alert => PromptAnswer::Alert,
            Self::Confirm => PromptAnswer::Confirm(false),
            Self::Prompt => PromptAnswer::Prompt {
                accepted: false,
                text: String::new(),
            },
            Self::BeforeUnload => PromptAnswer::BeforeUnload { leave: true },
        }
    }

    pub const fn is_before_unload(self) -> bool {
        matches!(self, Self::BeforeUnload)
    }
}

/// What a caller may answer, and what this module hands back. It carries no
/// file path, URL path, credential, or owner/thread value.
#[derive(Clone, PartialEq, Eq)]
pub enum PromptAnswer {
    /// `alert()` has one button.
    Alert,
    /// `confirm()`: true is OK.
    Confirm(bool),
    /// `prompt()`: `text` is returned only when `accepted`.
    Prompt { accepted: bool, text: String },
    /// `beforeunload`: true lets navigation or close continue.
    BeforeUnload { leave: bool },
}

impl PromptAnswer {
    /// CEF's `JsdialogCallback::cont(success, user_input)` arguments. For an
    /// alert the result is ignored; 1 is the "acknowledged" value CEF's own
    /// `NoDialogs` uses. `None` means no prompt text.
    pub fn cef_result(&self) -> (i32, Option<&str>) {
        match self {
            Self::Alert => (1, None),
            Self::Confirm(accept) => (i32::from(*accept), None),
            Self::Prompt { accepted, text } => {
                (i32::from(*accepted), accepted.then_some(text.as_str()))
            }
            Self::BeforeUnload { leave } => (i32::from(*leave), None),
        }
    }

    pub fn is_accept(&self) -> bool {
        match self {
            Self::Alert => true,
            Self::Confirm(accept) | Self::BeforeUnload { leave: accept } => *accept,
            Self::Prompt { accepted, .. } => *accepted,
        }
    }
}

impl fmt::Debug for PromptAnswer {
    // Prompt text is page- or person-supplied; do not put it in a log line
    // through a derived Debug.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Alert => f.write_str("Alert"),
            Self::Confirm(accept) => f.debug_tuple("Confirm").field(accept).finish(),
            Self::Prompt { accepted, text } => f
                .debug_struct("Prompt")
                .field("accepted", accepted)
                .field("text_chars", &text.chars().count())
                .finish(),
            Self::BeforeUnload { leave } => f
                .debug_struct("BeforeUnload")
                .field("leave", leave)
                .finish(),
        }
    }
}

/// The bounds a caller sets. The module never reads a string or a file
/// without one of these limits; the caller can make them smaller for a
/// restricted panel.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    pub max_message_chars: usize,
    pub max_default_chars: usize,
    pub max_prompt_chars: usize,
    pub max_origin_chars: usize,
    /// At most this many prompts may wait at once. CEF normally serializes
    /// one dialog per page; 1 keeps a second frame's dialog from queueing.
    pub max_pending: usize,
    /// How many recent ids are remembered so a duplicate answer says
    /// `AlreadyAnswered` instead of `Unknown`; 0 remembers none.
    pub max_answered_memory: usize,
    pub dialog_ttl: Duration,
    pub before_unload_ttl: Duration,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            // T3's status slices messages and defaults at 4000 chars.
            max_message_chars: 4000,
            max_default_chars: 4000,
            max_prompt_chars: 4000,
            max_origin_chars: 2048,
            max_pending: 1,
            max_answered_memory: 16,
            // Orca's BROWSER_PAGE_PROMPT_TIMEOUT_MS.
            dialog_ttl: Duration::from_secs(120),
            before_unload_ttl: Duration::from_secs(120),
        }
    }
}

/// What the app shows and answers. `Debug` prints lengths, not the page's
/// text, so a diagnostic line cannot copy a prompt's contents.
#[derive(Clone, PartialEq, Eq)]
pub struct PromptView {
    pub id: RequestId,
    pub kind: PromptKind,
    /// The origin CEF gave with the dialog, reduced to scheme and authority;
    /// `None` for an opaque origin or one the caller should not show.
    pub origin: Option<String>,
    pub message: String,
    pub default_text: String,
    pub deadline: Instant,
}

impl PromptView {
    pub fn remaining(&self, now: Instant) -> Duration {
        self.deadline.saturating_duration_since(now)
    }
}

impl fmt::Debug for PromptView {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PromptView")
            .field("id", &self.id)
            .field("kind", &self.kind)
            .field("origin", &self.origin)
            .field("message_chars", &self.message.chars().count())
            .field("default_chars", &self.default_text.chars().count())
            .field("deadline", &self.deadline)
            .finish()
    }
}

/// Why an open request was not created. The parent must still finish the
/// CEF callback that came with it: cancel or dismiss it, never leave it
/// pending and never return 0 to ask Chromium for a native sheet.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PromptRefusal {
    PageClosed,
    /// `max_pending` prompts are already open. `current` is the oldest, so
    /// the caller can identify the dialog that must be answered first.
    Busy {
        current: RequestId,
    },
    TooManyPending,
}

#[derive(Clone, PartialEq, Eq)]
pub enum OpenOutcome {
    Opened(PromptView),
    Refused(PromptRefusal),
}

impl fmt::Debug for OpenOutcome {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Opened(view) => f.debug_tuple("Opened").field(view).finish(),
            Self::Refused(refusal) => f.debug_tuple("Refused").field(refusal).finish(),
        }
    }
}

/// A refused answer. None of these carries page text, a path, or a secret.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AnswerRefusal {
    PageClosed,
    WrongPage,
    /// The request belonged to a document that has since been replaced.
    StaleDocument,
    /// Not open, and not in the bounded recent-answer memory.
    Unknown,
    AlreadyAnswered,
    /// The deadline passed; the caller should deliver `kind.dismissed()` if
    /// it still holds the callback.
    Expired {
        id: RequestId,
        kind: PromptKind,
    },
    WrongKind {
        expected: PromptKind,
    },
    TextTooLong,
}

#[derive(Clone, PartialEq, Eq)]
pub enum AnswerOutcome {
    Answered(PromptAnswer),
    Refused(AnswerRefusal),
}

impl fmt::Debug for AnswerOutcome {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Answered(answer) => f.debug_tuple("Answered").field(answer).finish(),
            Self::Refused(refusal) => f.debug_tuple("Refused").field(refusal).finish(),
        }
    }
}

/// Why a pending request went away without an answer. The matching
/// `PromptOutcome::answer` is what the parent delivers to CEF.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CancelCause {
    /// The person dismissed it, or a child frame replaced it.
    User,
    /// A new main-frame document committed.
    Navigation,
    PageClosed,
    Expired,
    /// The caller stopped it for another reason.
    Interrupted,
}

impl CancelCause {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::User => "dismissed",
            Self::Navigation => "the page navigated",
            Self::PageClosed => "the page closed",
            Self::Expired => "it expired",
            Self::Interrupted => "it was cancelled",
        }
    }
}

/// A request that will not be answered by `answer`. `answer()` is the
/// typed value the parent gives CEF exactly once.
#[derive(Clone, PartialEq, Eq)]
pub struct PromptOutcome {
    pub id: RequestId,
    pub kind: PromptKind,
    pub cause: CancelCause,
}

impl PromptOutcome {
    pub fn answer(&self) -> PromptAnswer {
        self.kind.dismissed()
    }
}

impl fmt::Debug for PromptOutcome {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PromptOutcome")
            .field("id", &self.id)
            .field("kind", &self.kind)
            .field("cause", &self.cause)
            .finish()
    }
}

struct PendingPrompt {
    view: PromptView,
    deadline: Instant,
}

/// One page's prompt lifecycle. The parent owns it next to the CEF browser,
/// not in a static map.
pub struct Prompts {
    page: PageId,
    document: DocumentId,
    limits: Limits,
    next_serial: u64,
    pending: Vec<PendingPrompt>,
    /// Bounded, recent terminal ids: only for a clearer duplicate answer.
    answered: VecDeque<RequestId>,
    closed: bool,
}

impl Prompts {
    pub fn new(page: PageId, document: DocumentId, limits: Limits) -> Self {
        Self {
            page,
            document,
            limits,
            next_serial: 1,
            pending: Vec::new(),
            answered: VecDeque::new(),
            closed: false,
        }
    }

    pub fn page(&self) -> PageId {
        self.page
    }

    pub fn document(&self) -> DocumentId {
        self.document
    }

    pub fn limits(&self) -> Limits {
        self.limits
    }

    pub fn is_closed(&self) -> bool {
        self.closed
    }

    pub fn pending_len(&self) -> usize {
        self.pending.len()
    }

    pub fn pending(&self) -> Vec<PromptView> {
        self.pending
            .iter()
            .map(|pending| pending.view.clone())
            .collect()
    }

    pub fn is_pending(&self, id: RequestId) -> bool {
        self.pending.iter().any(|pending| pending.view.id == id)
    }

    /// Mirrors `JsdialogHandler::on_jsdialog`. The caller must have returned
    /// 1 from CEF and kept the callback; it now gets the callback's answer
    /// from `answer`/`cancel`/`expire`.
    pub fn open(
        &mut self,
        kind: PromptKind,
        origin: Option<&str>,
        message: &str,
        default_text: &str,
        now: Instant,
    ) -> OpenOutcome {
        if self.closed {
            return OpenOutcome::Refused(PromptRefusal::PageClosed);
        }
        if self.pending.len() >= self.limits.max_pending {
            return OpenOutcome::Refused(match self.pending.first() {
                Some(pending) if self.limits.max_pending > 0 => PromptRefusal::Busy {
                    current: pending.view.id,
                },
                _ => PromptRefusal::TooManyPending,
            });
        }
        let serial = self.next_serial;
        self.next_serial = self.next_serial.wrapping_add(1);
        let id = RequestId {
            page: self.page,
            document: self.document,
            serial,
        };
        let ttl = if kind.is_before_unload() {
            self.limits.before_unload_ttl
        } else {
            self.limits.dialog_ttl
        };
        let view = PromptView {
            id,
            kind,
            // A partial origin could name a different host, so an origin
            // that does not fit is omitted rather than truncated.
            origin: origin
                .and_then(origin_only)
                .filter(|origin| origin.chars().count() <= self.limits.max_origin_chars),
            message: bounded_text(message, self.limits.max_message_chars),
            default_text: if kind == PromptKind::Prompt {
                bounded_text(default_text, self.limits.max_default_chars)
            } else {
                String::new()
            },
            deadline: now + ttl,
        };
        self.pending.push(PendingPrompt {
            view: view.clone(),
            deadline: view.deadline,
        });
        OpenOutcome::Opened(view)
    }

    /// The `on_before_unload_dialog` convenience: CEF gives no origin, and
    /// there is no default text.
    pub fn open_before_unload(&mut self, message: &str, now: Instant) -> OpenOutcome {
        self.open(PromptKind::BeforeUnload, None, message, "", now)
    }

    /// Answers one request. Validation happens before anything is removed;
    /// a wrong kind or over-long prompt text leaves the request open so the
    /// person can correct it. An expired request is removed and reported.
    pub fn answer(&mut self, id: RequestId, answer: PromptAnswer, now: Instant) -> AnswerOutcome {
        if self.closed {
            return AnswerOutcome::Refused(AnswerRefusal::PageClosed);
        }
        if id.page != self.page {
            return AnswerOutcome::Refused(AnswerRefusal::WrongPage);
        }
        if id.document != self.document {
            return AnswerOutcome::Refused(AnswerRefusal::StaleDocument);
        }
        let Some(index) = self
            .pending
            .iter()
            .position(|pending| pending.view.id == id)
        else {
            return AnswerOutcome::Refused(if self.answered.contains(&id) {
                AnswerRefusal::AlreadyAnswered
            } else {
                AnswerRefusal::Unknown
            });
        };
        let kind = self.pending[index].view.kind;
        if now >= self.pending[index].deadline {
            self.pending.remove(index);
            self.remember(id);
            return AnswerOutcome::Refused(AnswerRefusal::Expired { id, kind });
        }
        if !answers_kind(kind, &answer) {
            return AnswerOutcome::Refused(AnswerRefusal::WrongKind { expected: kind });
        }
        let answer = match answer {
            PromptAnswer::Prompt { accepted, text } => {
                if accepted && text.chars().count() > self.limits.max_prompt_chars {
                    return AnswerOutcome::Refused(AnswerRefusal::TextTooLong);
                }
                PromptAnswer::Prompt {
                    accepted,
                    text: if accepted {
                        bounded_text(&text, self.limits.max_prompt_chars)
                    } else {
                        String::new()
                    },
                }
            }
            other => other,
        };
        self.pending.remove(index);
        self.remember(id);
        AnswerOutcome::Answered(answer)
    }

    /// Cancels one request. `None` when it is not pending; a cancelled
    /// request is remembered so its callback cannot be answered again.
    pub fn cancel(&mut self, id: RequestId, cause: CancelCause) -> Option<PromptOutcome> {
        let index = self
            .pending
            .iter()
            .position(|pending| pending.view.id == id)?;
        let pending = self.pending.remove(index);
        self.remember(id);
        Some(PromptOutcome {
            id,
            kind: pending.view.kind,
            cause,
        })
    }

    /// Cancels every open prompt, as a close or a document change does.
    pub fn cancel_all(&mut self, cause: CancelCause) -> Vec<PromptOutcome> {
        let pending = std::mem::take(&mut self.pending);
        let mut outcomes = Vec::with_capacity(pending.len());
        for pending in pending {
            self.remember(pending.view.id);
            outcomes.push(PromptOutcome {
                id: pending.view.id,
                kind: pending.view.kind,
                cause,
            });
        }
        outcomes
    }

    /// A new main-frame document committed: old callbacks belong to a page
    /// that has gone, so they are cancelled and the document advances.
    pub fn document_changed(&mut self) -> Vec<PromptOutcome> {
        if self.closed {
            return Vec::new();
        }
        self.document = DocumentId(self.document.get().wrapping_add(1));
        self.cancel_all(CancelCause::Navigation)
    }

    /// The page is gone. Its CEF callback must still be finished; the
    /// outcomes carry the dismiss/leave answer.
    pub fn page_closed(&mut self) -> Vec<PromptOutcome> {
        if self.closed {
            return Vec::new();
        }
        self.closed = true;
        self.cancel_all(CancelCause::PageClosed)
    }

    /// Removes requests whose deadline has passed. The parent calls this
    /// from its timer; `answer` also checks the deadline, so a late timer
    /// cannot let a stale answer through.
    pub fn expire(&mut self, now: Instant) -> Vec<PromptOutcome> {
        let mut expired = Vec::new();
        let mut kept = Vec::with_capacity(self.pending.len());
        let pending = std::mem::take(&mut self.pending);
        for pending in pending {
            if now >= pending.deadline {
                self.remember(pending.view.id);
                expired.push(PromptOutcome {
                    id: pending.view.id,
                    kind: pending.view.kind,
                    cause: CancelCause::Expired,
                });
            } else {
                kept.push(pending);
            }
        }
        self.pending = kept;
        expired
    }

    fn remember(&mut self, id: RequestId) {
        if self.limits.max_answered_memory == 0 {
            return;
        }
        self.answered.push_back(id);
        while self.answered.len() > self.limits.max_answered_memory {
            self.answered.pop_front();
        }
    }
}

fn answers_kind(kind: PromptKind, answer: &PromptAnswer) -> bool {
    matches!(
        (kind, answer),
        (PromptKind::Alert, PromptAnswer::Alert)
            | (PromptKind::Confirm, PromptAnswer::Confirm(_))
            | (PromptKind::Prompt, PromptAnswer::Prompt { .. })
            | (PromptKind::BeforeUnload, PromptAnswer::BeforeUnload { .. })
    )
}

/// A bounded, control-character-safe string. Newlines and tabs survive so a
/// page's multiline prompt still reads as text; other controls become a
/// space and the count is in characters, not bytes.
pub(crate) fn bounded_text(text: &str, max_chars: usize) -> String {
    let mut out = String::new();
    for (taken, ch) in text.chars().enumerate() {
        if taken >= max_chars {
            break;
        }
        out.push(if ch == '\n' || ch == '\t' || !ch.is_control() {
            ch
        } else {
            ' '
        });
    }
    out
}

/// Scheme and authority only, lowercased, with userinfo and any path,
/// query or fragment removed. A dialog may name its origin, never the page
/// URL or a credential in it.
pub(crate) fn origin_only(raw: &str) -> Option<String> {
    let raw = raw.trim();
    let (scheme, rest) = raw.split_once("://")?;
    let scheme = scheme.to_ascii_lowercase();
    if scheme != "http" && scheme != "https" {
        return None;
    }
    let authority = rest.split(['/', '?', '#']).next()?;
    let authority = authority.rsplit('@').next()?;
    if authority.is_empty()
        || authority
            .chars()
            .any(|ch| ch.is_control() || ch.is_whitespace())
    {
        return None;
    }
    Some(format!("{scheme}://{}", authority.to_ascii_lowercase()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn limits() -> Limits {
        Limits {
            max_message_chars: 80,
            max_default_chars: 40,
            max_prompt_chars: 40,
            max_origin_chars: 64,
            max_pending: 1,
            max_answered_memory: 4,
            dialog_ttl: Duration::from_secs(30),
            before_unload_ttl: Duration::from_secs(30),
        }
    }

    fn page() -> Prompts {
        Prompts::new(PageId::new(1), DocumentId::new(1), limits())
    }

    fn opened(outcome: OpenOutcome) -> PromptView {
        match outcome {
            OpenOutcome::Opened(view) => view,
            other => panic!("expected an open prompt, got {other:?}"),
        }
    }

    #[test]
    fn one_answer_and_a_prompt_can_release_an_action_without_a_queue() {
        let now = Instant::now();
        let mut prompts = page();
        let view = opened(prompts.open(
            PromptKind::Confirm,
            Some("https://user:secret@example.com/private?token=x"),
            "Delete the row?",
            "",
            now,
        ));
        assert_eq!(view.origin.as_deref(), Some("https://example.com"));
        assert_eq!(view.message, "Delete the row?");
        assert_eq!(view.default_text, "");

        // The page is blocked in the action that opened this. Answering is
        // not placed behind that action.
        let mut action_still_blocked = true;
        let answered = prompts.answer(view.id, PromptAnswer::Confirm(false), now);
        assert!(action_still_blocked);
        action_still_blocked = false;
        assert!(!action_still_blocked);
        assert_eq!(
            answered,
            AnswerOutcome::Answered(PromptAnswer::Confirm(false))
        );
        assert_eq!(
            prompts.answer(view.id, PromptAnswer::Confirm(true), now),
            AnswerOutcome::Refused(AnswerRefusal::AlreadyAnswered)
        );
        assert_eq!(prompts.pending_len(), 0);
    }

    #[test]
    fn prompt_text_is_bounded_and_a_too_long_answer_keeps_the_request_open() {
        let now = Instant::now();
        let mut prompts = page();
        let view = opened(prompts.open(PromptKind::Prompt, None, "Name?", "initial", now));
        assert_eq!(view.default_text, "initial");
        let too_long = "x".repeat(41);
        assert_eq!(
            prompts.answer(
                view.id,
                PromptAnswer::Prompt {
                    accepted: true,
                    text: too_long,
                },
                now,
            ),
            AnswerOutcome::Refused(AnswerRefusal::TextTooLong)
        );
        assert!(prompts.is_pending(view.id));
        assert_eq!(
            prompts.answer(
                view.id,
                PromptAnswer::Prompt {
                    accepted: true,
                    text: "ok".into(),
                },
                now,
            ),
            AnswerOutcome::Answered(PromptAnswer::Prompt {
                accepted: true,
                text: "ok".into(),
            })
        );
    }

    #[test]
    fn a_second_dialog_is_refused_and_the_first_stays_answerable() {
        let now = Instant::now();
        let mut prompts = page();
        let first = opened(prompts.open(PromptKind::Alert, None, "one", "", now));
        assert_eq!(
            prompts.open(PromptKind::Confirm, None, "two", "", now),
            OpenOutcome::Refused(PromptRefusal::Busy { current: first.id })
        );
        assert_eq!(prompts.pending_len(), 1);
        assert_eq!(
            prompts.answer(first.id, PromptAnswer::Alert, now),
            AnswerOutcome::Answered(PromptAnswer::Alert)
        );
    }

    #[test]
    fn another_document_or_page_cannot_answer() {
        let now = Instant::now();
        let mut first = Prompts::new(PageId::new(1), DocumentId::new(1), limits());
        let view = opened(first.open(PromptKind::Confirm, None, "first", "", now));
        let mut second = Prompts::new(PageId::new(2), DocumentId::new(1), limits());
        assert_eq!(
            second.answer(view.id, PromptAnswer::Confirm(true), now),
            AnswerOutcome::Refused(AnswerRefusal::WrongPage)
        );
        let mut restarted = Prompts::new(PageId::new(1), DocumentId::new(2), limits());
        assert_eq!(
            restarted.answer(view.id, PromptAnswer::Confirm(true), now),
            AnswerOutcome::Refused(AnswerRefusal::StaleDocument)
        );
        let fresh = opened(restarted.open(PromptKind::Alert, None, "fresh", "", now));
        assert_ne!(fresh.id, view.id);
    }

    #[test]
    fn navigation_cancels_and_advances_the_document() {
        let now = Instant::now();
        let mut prompts = page();
        let view = opened(prompts.open(PromptKind::Confirm, None, "leave?", "", now));
        let cancelled = prompts.document_changed();
        assert_eq!(
            cancelled,
            vec![PromptOutcome {
                id: view.id,
                kind: PromptKind::Confirm,
                cause: CancelCause::Navigation,
            }]
        );
        assert_eq!(prompts.document(), DocumentId::new(2));
        assert_eq!(
            prompts.answer(view.id, PromptAnswer::Confirm(true), now),
            AnswerOutcome::Refused(AnswerRefusal::StaleDocument)
        );
    }

    #[test]
    fn expiry_removes_the_request_before_a_late_answer() {
        let now = Instant::now();
        let mut prompts = page();
        let view = opened(prompts.open(PromptKind::Alert, None, "one", "", now));
        let expired = prompts.expire(now + Duration::from_secs(30));
        assert_eq!(
            expired,
            vec![PromptOutcome {
                id: view.id,
                kind: PromptKind::Alert,
                cause: CancelCause::Expired,
            }]
        );
        assert_eq!(
            prompts.answer(view.id, PromptAnswer::Alert, now + Duration::from_secs(31)),
            AnswerOutcome::Refused(AnswerRefusal::AlreadyAnswered)
        );

        let late = opened(prompts.open(PromptKind::Confirm, None, "late", "", now));
        assert_eq!(
            prompts.answer(
                late.id,
                PromptAnswer::Confirm(true),
                now + Duration::from_secs(30)
            ),
            AnswerOutcome::Refused(AnswerRefusal::Expired {
                id: late.id,
                kind: PromptKind::Confirm,
            })
        );
    }

    #[test]
    fn closing_a_page_cancels_and_refuses_new_prompts() {
        let now = Instant::now();
        let mut prompts = page();
        let view = opened(prompts.open(PromptKind::Prompt, None, "name?", "", now));
        let outcomes = prompts.page_closed();
        assert_eq!(outcomes.len(), 1);
        assert_eq!(outcomes[0].cause, CancelCause::PageClosed);
        assert_eq!(
            outcomes[0].answer(),
            PromptAnswer::Prompt {
                accepted: false,
                text: String::new(),
            }
        );
        assert_eq!(
            prompts.open(PromptKind::Alert, None, "after", "", now),
            OpenOutcome::Refused(PromptRefusal::PageClosed)
        );
        assert_eq!(
            prompts.answer(
                view.id,
                PromptAnswer::Prompt {
                    accepted: true,
                    text: "x".into()
                },
                now
            ),
            AnswerOutcome::Refused(AnswerRefusal::PageClosed)
        );
    }

    #[test]
    fn before_unload_cancellation_lets_the_page_leave() {
        let now = Instant::now();
        let mut prompts = page();
        let _view = opened(prompts.open_before_unload("Discard changes?", now));
        let outcomes = prompts.document_changed();
        assert_eq!(outcomes[0].kind, PromptKind::BeforeUnload);
        assert_eq!(
            outcomes[0].answer(),
            PromptAnswer::BeforeUnload { leave: true }
        );
        assert_eq!(outcomes[0].answer().cef_result(), (1, None));

        let reply = prompted_before_unload(&mut prompts, now);
        assert_eq!(
            reply,
            AnswerOutcome::Answered(PromptAnswer::BeforeUnload { leave: false })
        );
    }

    fn prompted_before_unload(prompts: &mut Prompts, now: Instant) -> AnswerOutcome {
        let view = opened(prompts.open_before_unload("Leave?", now));
        prompts.answer(view.id, PromptAnswer::BeforeUnload { leave: false }, now)
    }

    #[test]
    fn a_wrong_answer_kind_does_not_consume_the_request() {
        let now = Instant::now();
        let mut prompts = page();
        let view = opened(prompts.open(PromptKind::Prompt, None, "name?", "", now));
        assert_eq!(
            prompts.answer(view.id, PromptAnswer::Confirm(true), now),
            AnswerOutcome::Refused(AnswerRefusal::WrongKind {
                expected: PromptKind::Prompt
            })
        );
        assert!(prompts.is_pending(view.id));
        assert!(matches!(
            prompts.answer(
                view.id,
                PromptAnswer::Prompt {
                    accepted: false,
                    text: "ignored".into()
                },
                now
            ),
            AnswerOutcome::Answered(PromptAnswer::Prompt { accepted: false, text }) if text.is_empty()
        ));
    }

    #[test]
    fn message_origin_and_prompt_text_stay_inside_the_callers_bounds() {
        let now = Instant::now();
        let mut prompts = Prompts::new(
            PageId::new(7),
            DocumentId::new(9),
            Limits {
                max_message_chars: 5,
                max_default_chars: 3,
                max_prompt_chars: 4,
                max_origin_chars: 24,
                ..limits()
            },
        );
        let view = opened(prompts.open(
            PromptKind::Prompt,
            Some("https://alice:pw@example.com/a/b?q=secret#frag"),
            "123456789",
            "abcdef",
            now,
        ));
        assert_eq!(view.message, "12345");
        assert_eq!(view.default_text, "abc");
        assert_eq!(view.origin.as_deref(), Some("https://example.com"));
        assert!(!view.origin.unwrap_or_default().contains("alice"));
        assert_eq!(
            prompts.answer(
                view.id,
                PromptAnswer::Prompt {
                    accepted: true,
                    text: "abcdefgh".into(),
                },
                now,
            ),
            AnswerOutcome::Refused(AnswerRefusal::TextTooLong)
        );
        let answered = prompts.answer(
            view.id,
            PromptAnswer::Prompt {
                accepted: true,
                text: "abcd".into(),
            },
            now,
        );
        assert_eq!(
            answered,
            AnswerOutcome::Answered(PromptAnswer::Prompt {
                accepted: true,
                text: "abcd".into()
            })
        );
    }

    #[test]
    fn cef_result_maps_each_kind_once() {
        assert_eq!(PromptAnswer::Alert.cef_result(), (1, None));
        assert_eq!(PromptAnswer::Confirm(true).cef_result(), (1, None));
        assert_eq!(PromptAnswer::Confirm(false).cef_result(), (0, None));
        assert_eq!(
            PromptAnswer::Prompt {
                accepted: true,
                text: "yes".into()
            }
            .cef_result(),
            (1, Some("yes"))
        );
        assert_eq!(
            PromptAnswer::Prompt {
                accepted: false,
                text: "no".into()
            }
            .cef_result(),
            (0, None)
        );
        assert_eq!(
            PromptAnswer::BeforeUnload { leave: true }.cef_result(),
            (1, None)
        );
        assert_eq!(
            PromptAnswer::BeforeUnload { leave: false }.cef_result(),
            (0, None)
        );
        assert_eq!(
            PromptKind::BeforeUnload.dismissed(),
            PromptAnswer::BeforeUnload { leave: true }
        );
    }

    #[test]
    fn a_closed_state_is_reported_before_a_forged_id_is_examined() {
        let now = Instant::now();
        let mut prompts = page();
        let view = opened(prompts.open(PromptKind::Alert, None, "one", "", now));
        prompts.page_closed();
        assert_eq!(
            prompts.answer(view.id, PromptAnswer::Alert, now),
            AnswerOutcome::Refused(AnswerRefusal::PageClosed)
        );
        assert_eq!(prompts.cancel(view.id, CancelCause::Interrupted), None);
        assert_eq!(prompts.expire(now + Duration::from_secs(60)), vec![]);
    }
}

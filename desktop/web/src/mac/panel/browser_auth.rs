// SEC-02's pure Browser HTTP authentication boundary.
//
// CEF's `RequestHandler::GetAuthCredentials` is called on the IO thread with
// only a browser, the challenge facts, and an `AuthCallback`:
//
// - `origin_url` is the native URL of the authentication request;
// - `is_proxy` says whether the challenger is a proxy;
// - `host`, `port`, `realm` and `scheme` describe the challenge (scheme is
//   the authentication scheme, such as `basic` or `digest`, not a URL
//   scheme);
// - `CefAuthCallback::cont(username, password)` or `cancel()` may be called
//   later. CEF's `AuthCallbackImpl` captures its UI-bound task runner and
//   posts a continuation called from another thread back to that runner
//   (`libcef/browser/net_service/login_delegate.cc` at e603d97d,
//   `AuthCallbackImpl::Continue`/`Cancel`).
//
// The callback is not a page prompt. It is a person-owned credential door:
// one page may hold at most one challenge, only a selected Browser page in
// this app may open it, and a credential is supplied only by a deliberate
// click in that page's own bar. This module keeps no credential; the CEF
// handler owns the callback and drops it exactly once.
//
// What CEF does not provide is just as important:
//
// - there is no frame, request, method or body in `GetAuthCredentials`, so
//   the app cannot tell a top-level navigation from a same-origin child
//   frame or a same-origin subresource;
// - `origin_url` is a native CEF value. Only its canonical origin is used;
// - Chromium may reuse an authentication answer for the origin in memory.
//
// The boundary therefore accepts only a challenge whose native origin is
// exactly the live top-level document's origin and whose challenge host and
// port are that same origin. Production also requires HTTPS. A proxy, a
// foreign origin, an insecure production origin, an unsupported
// authentication scheme, or a caller that has only a browser (no live
// top-document evidence) is refused with the callback returned to the caller
// for a single cancel. The residual source limitation is explicit: a
// same-origin child frame or subresource is indistinguishable from the top
// document in this CEF callback, and the UI/protocol must not claim
// top-frame-only acceptance. It cannot receive credentials for another
// origin. The app keeps no URL path, request body, realm text or password.
//
// The one HTTP exception is a compile/automation-only exact loopback fixture;
// production credentials require HTTPS. The module is independent of CEF so
// its state, one-answer rule, expiry and synthetic loopback HTTP fixture run
// without a web runtime.

use super::prompts::{DocumentId, PageId};
use std::fmt;
use std::time::{Duration, Instant};
use threadbear_core::browser_data::Origin;

/// How long a challenge waits for the person. The callback is cancelled when
/// this passes, so a page cannot hold an authentication request open behind
/// a bar that was never drawn.
pub const AUTH_TIMEOUT: Duration = Duration::from_secs(60);

/// The most a native origin may carry. A longer value is refused before it is
/// copied into page state.
pub const MAX_ORIGIN_BYTES: usize = 2048;

/// Bounds on a person's one answer. They are far above an ordinary login and
/// keep a paste or a scripted fixture from turning into an unbounded value.
pub const MAX_USERNAME_BYTES: usize = 256;
pub const MAX_PASSWORD_BYTES: usize = 1024;

/// One CEF authentication callback, abstracted so the state and its tests do
/// not need a web runtime. The real implementation is in
/// `browser_auth_cef.rs`.
pub trait AuthHandle: Clone + Send + 'static {
    /// Continue exactly this challenge. The implementation copies the values
    /// into CEF's callback and must not retain them.
    fn accept(self, username: &str, password: &str);
    /// Cancel exactly this challenge.
    fn cancel(self);
}

/// A password supplied by the person. It is never `Clone`, has a redacted
/// `Debug`, and its bytes are overwritten when it is dropped.
pub struct Secret(Vec<u8>);

impl Secret {
    fn new(value: String) -> Self {
        Self(value.into_bytes())
    }

    fn as_str(&self) -> &str {
        // Only `AuthAnswer::accept` creates this from a `String`, so the
        // bytes are UTF-8. An invalid value can only come from a bug, and is
        // refused rather than panicking.
        std::str::from_utf8(&self.0).unwrap_or_default()
    }
}

impl Drop for Secret {
    fn drop(&mut self) {
        self.0.fill(0);
    }
}

impl fmt::Debug for Secret {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("Secret(<redacted>)")
    }
}

/// The one answer a person may give. `Cancel` is the safe default.
pub enum AuthAnswer {
    Cancel,
    Accept { username: String, password: Secret },
}

impl AuthAnswer {
    pub fn accept(username: String, password: String) -> Self {
        Self::Accept {
            username,
            password: Secret::new(password),
        }
    }
}

impl fmt::Debug for AuthAnswer {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Cancel => formatter.write_str("Cancel"),
            Self::Accept { username, password } => formatter
                .debug_struct("Accept")
                .field("username_chars", &username.chars().count())
                .field("password", password)
                .finish(),
        }
    }
}

/// The authentication schemes this boundary will carry. NTLM, Negotiate and
/// every unknown value are refused rather than guessed at.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AuthScheme {
    Basic,
    Digest,
}

impl AuthScheme {
    fn parse(raw: &str) -> Option<Self> {
        match raw.to_ascii_lowercase().as_str() {
            "basic" => Some(Self::Basic),
            "digest" => Some(Self::Digest),
            _ => None,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Basic => "basic",
            Self::Digest => "digest",
        }
    }
}

/// How a credential may be carried. Production accepts HTTPS only; the
/// synthetic loopback fixture is a compile/automation-only exception.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Transport<'a> {
    HttpsOnly,
    LocalFixture { origin: &'a str },
}

/// Whether an origin is the exact local fixture host. The fixture is HTTP on
/// this machine's loopback only; no name, wildcard or other host qualifies.
pub fn is_local_fixture_origin(origin: &Origin) -> bool {
    let host = origin.host().as_str();
    origin.scheme().as_str() == "http" && (host == "127.0.0.1" || host == "[::1]")
}

/// Whether a canonical origin string is the exact local fixture host.
pub fn is_local_fixture_origin_url(raw: &str) -> bool {
    Origin::from_url(raw)
        .ok()
        .is_some_and(|origin| is_local_fixture_origin(&origin))
}

/// CEF's native challenge values. There is no credential, page string, path,
/// query or body here.
#[derive(Clone, Copy, Debug)]
pub struct Challenge<'a> {
    pub origin_url: &'a str,
    pub is_proxy: bool,
    pub host: &'a str,
    pub port: i32,
    pub scheme: Option<&'a str>,
}

/// What the parent can prove about the request. `TopDocument` means the
/// browser's committed main-frame document is at this exact origin. The
/// CEF-only `BrowserOnly` value is test support for the refusal path; no
/// production caller supplies it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Evidence {
    TopDocument {
        document: DocumentId,
        origin: Origin,
    },
    #[cfg(test)]
    BrowserOnly,
}

/// Why a challenge was not opened. Every value is a refusal; none is a quiet
/// allow.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    Proxy,
    InvalidOrigin,
    TargetMismatch,
    UnsupportedScheme,
    InsecureTransport,
    NonLocalFixture,
    EmptyHost,
    FrameAuthority,
    StaleDocument,
    Pending,
    Closed,
}

impl Refusal {
    #[cfg(test)]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Proxy => "the challenge is from a proxy",
            Self::InvalidOrigin => "the challenge origin is not a named http or https origin",
            Self::TargetMismatch => "the challenge host or port is not the origin's",
            Self::UnsupportedScheme => {
                "the challenge uses an authentication scheme this boundary does not carry"
            }
            Self::InsecureTransport => "production credentials require HTTPS",
            Self::NonLocalFixture => "the fixture transport is only its exact local HTTP origin",
            Self::EmptyHost => "the challenge has no host",
            Self::FrameAuthority => "CEF supplied no live top-document authority",
            Self::StaleDocument => "the challenge belongs to a different document",
            Self::Pending => "the page already has an authentication challenge",
            Self::Closed => "the page is closed",
        }
    }
}

/// One opened challenge, redacted for the person's bar and the automation
/// dump. It contains no realm text, path, credential or CEF handle.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AuthView {
    pub id: u64,
    pub profile: u64,
    pub page: u64,
    pub document: u64,
    pub origin: String,
    pub scheme: &'static str,
}

/// The last settlement this page observed. Diagnostic only; it never grants
/// and carries no credential.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AuthDecision {
    pub id: u64,
    pub page: u64,
    pub document: u64,
    pub origin: String,
    pub reason: &'static str,
    pub granted: bool,
}

/// The app-owned half of the answer's second check. The GPUI bar builds this
/// from the selected tab and the committed page address, never from CEF.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SelectedAuthContext {
    pub profile: u64,
    pub window: u64,
    pub page: u64,
    pub document: u64,
    pub origin: String,
    pub generation: u64,
}

/// The result of opening one native callback. `Refused` returns the handle so
/// the caller can cancel it exactly once. The opened view is in page state;
/// the checked helper below returns it with an exact refusal reason for tests.
pub enum OpenOutcome<H> {
    Opened,
    Refused(H),
}

/// One callback to settle, or an answer that touched nothing.
pub enum AnswerOutcome<H> {
    Settled(Settlement<H>),
    Refused,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AnswerRefusal {
    NoRequest,
    EmptyCredential,
    InvalidCredential,
}

impl AnswerRefusal {
    #[cfg(test)]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::NoRequest => "there is no matching authentication challenge",
            Self::EmptyCredential => "both a username and a password are required",
            Self::InvalidCredential => {
                "the username or password is too long or contains a control character"
            }
        }
    }
}

/// A taken callback and its one answer. It is dropped without settling if the
/// page closes first; `LiveAuth::clear` is that path.
pub struct Settlement<H> {
    handle: H,
    answer: AuthAnswer,
}

impl<H: AuthHandle> Settlement<H> {
    pub fn settle(self) {
        match self.answer {
            AuthAnswer::Cancel => self.handle.cancel(),
            AuthAnswer::Accept { username, password } => {
                self.handle.accept(&username, password.as_str());
            }
        }
    }
}

struct Pending<H> {
    id: u64,
    page: PageId,
    document: DocumentId,
    generation: u64,
    profile_instance: u64,
    origin: Origin,
    scheme: AuthScheme,
    expires_at: Instant,
    handle: H,
}

impl<H> Pending<H> {
    fn view(&self) -> AuthView {
        AuthView {
            id: self.id,
            profile: self.profile_instance,
            page: self.page.get(),
            document: self.document.get(),
            origin: self.origin.as_str(),
            scheme: self.scheme.as_str(),
        }
    }
}

/// One Browser page's authentication state. The page owns this next to its
/// CEF browser, never in a process-global registry.
pub struct LiveAuth<H: AuthHandle> {
    page: PageId,
    document: DocumentId,
    profile_instance: u64,
    next: u64,
    pending: Option<Pending<H>>,
    last: Option<AuthDecision>,
    closed: bool,
}

impl<H: AuthHandle> LiveAuth<H> {
    pub fn new(page: PageId, profile_instance: u64) -> Self {
        Self {
            page,
            document: DocumentId::new(0),
            profile_instance,
            next: 1,
            pending: None,
            last: None,
            closed: false,
        }
    }

    pub fn page(&self) -> PageId {
        self.page
    }

    pub fn document(&self) -> DocumentId {
        self.document
    }

    pub fn generation(&self) -> u64 {
        self.document.get()
    }

    pub fn is_pending(&self) -> bool {
        self.pending.is_some()
    }

    pub fn last(&self) -> Option<&AuthDecision> {
        self.last.as_ref()
    }

    /// The challenge the person may answer. An expired one returns none; the
    /// timeout task settles it as a cancel.
    pub fn view(&self, now: Instant) -> Option<AuthView> {
        let pending = self.pending.as_ref()?;
        if now >= pending.expires_at {
            return None;
        }
        Some(pending.view())
    }

    /// Open one native callback. `Refused` hands the handle back so the CEF
    /// adapter can cancel it without ever holding it in page state.
    pub fn open(
        &mut self,
        challenge: &Challenge<'_>,
        evidence: Evidence,
        transport: Transport<'_>,
        handle: H,
        now: Instant,
    ) -> OpenOutcome<H> {
        match self.open_checked(challenge, evidence, transport, handle, now) {
            Ok(_) => OpenOutcome::Opened,
            Err((_, handle)) => OpenOutcome::Refused(handle),
        }
    }

    /// The checked form used by the production wrapper and the policy tests.
    /// Production only needs the handle and the opened view through page
    /// state; the refusal reason is not logged or exposed.
    fn open_checked(
        &mut self,
        challenge: &Challenge<'_>,
        evidence: Evidence,
        transport: Transport<'_>,
        handle: H,
        now: Instant,
    ) -> Result<AuthView, (Refusal, H)> {
        if self.closed {
            return Err((Refusal::Closed, handle));
        }
        if self.pending.is_some() {
            return Err((Refusal::Pending, handle));
        }
        let valid = match validate(challenge, transport) {
            Ok(valid) => valid,
            Err(refusal) => return Err((refusal, handle)),
        };
        let origin = match evidence {
            Evidence::TopDocument { document, origin } => {
                if document != self.document {
                    return Err((Refusal::StaleDocument, handle));
                }
                if origin != valid.origin {
                    return Err((Refusal::FrameAuthority, handle));
                }
                origin
            }
            #[cfg(test)]
            Evidence::BrowserOnly => {
                return Err((Refusal::FrameAuthority, handle));
            }
        };
        let Some(expires_at) = now.checked_add(AUTH_TIMEOUT) else {
            return Err((Refusal::FrameAuthority, handle));
        };
        let id = self.next;
        self.next = self.next.wrapping_add(1);
        let pending = Pending {
            id,
            page: self.page,
            document: self.document,
            generation: self.document.get(),
            profile_instance: self.profile_instance,
            origin,
            scheme: valid.scheme,
            expires_at,
            handle,
        };
        let view = pending.view();
        self.pending = Some(pending);
        Ok(view)
    }

    /// Answer exactly one request. A stale, cross-tab, cross-origin or
    /// replaced-document answer cancels the callback rather than leaving it
    /// open; an empty credential touches nothing.
    pub fn answer(
        &mut self,
        id: u64,
        answer: AuthAnswer,
        selected: &SelectedAuthContext,
        now: Instant,
    ) -> AnswerOutcome<H> {
        match self.answer_checked(id, answer, selected, now) {
            Ok(settled) => AnswerOutcome::Settled(settled),
            Err(_) => AnswerOutcome::Refused,
        }
    }

    /// The checked form used by the production wrapper and the policy tests.
    /// Production only needs the settlement or the fact that nothing was
    /// touched; refusal reasons are not logged or exposed.
    fn answer_checked(
        &mut self,
        id: u64,
        answer: AuthAnswer,
        selected: &SelectedAuthContext,
        now: Instant,
    ) -> Result<Settlement<H>, AnswerRefusal> {
        let Some(pending) = self.pending.as_ref() else {
            return Err(AnswerRefusal::NoRequest);
        };
        if pending.id != id {
            return Err(AnswerRefusal::NoRequest);
        }
        let expired = now >= pending.expires_at;
        let stale = !self.selected_matches(pending, selected);
        if expired || stale {
            let reason = if expired { "timeout" } else { "stale" };
            return match self.take_cancel(reason) {
                Some(settled) => Ok(settled),
                None => Err(AnswerRefusal::NoRequest),
            };
        }
        if let AuthAnswer::Accept { username, password } = &answer {
            if username.trim().is_empty() || password.as_str().is_empty() {
                return Err(AnswerRefusal::EmptyCredential);
            }
            if username.len() > MAX_USERNAME_BYTES
                || password.as_str().len() > MAX_PASSWORD_BYTES
                || username.chars().any(char::is_control)
                || password.as_str().chars().any(char::is_control)
            {
                return Err(AnswerRefusal::InvalidCredential);
            }
        }
        let Some(pending) = self.pending.take() else {
            return Err(AnswerRefusal::NoRequest);
        };
        match answer {
            AuthAnswer::Cancel => {
                self.record(&pending, "cancelled", false);
                Ok(Settlement {
                    handle: pending.handle,
                    answer: AuthAnswer::Cancel,
                })
            }
            AuthAnswer::Accept { .. } => {
                self.record(&pending, "accepted", true);
                Ok(Settlement {
                    handle: pending.handle,
                    answer,
                })
            }
        }
    }

    /// A cross-document commit invalidates the callback and the document
    /// identity before the new page can ask again.
    pub fn document_changed(&mut self) -> Option<Settlement<H>> {
        if self.closed {
            return None;
        }
        self.document = DocumentId::new(self.document.get().wrapping_add(1));
        self.take_cancel("navigation")
    }

    /// The selected tab went away, was replaced or was hidden.
    pub fn dismiss(&mut self) -> Option<Settlement<H>> {
        self.take_cancel("selection")
    }

    /// The CEF browser is closing, while its callback is still valid.
    pub fn page_closed(&mut self) -> Option<Settlement<H>> {
        self.closed = true;
        self.take_cancel("page_closed")
    }

    /// The page is going away; do not call a callback CEF may have already
    /// released. `page_closed` handles the valid path.
    pub fn clear(&mut self) {
        self.closed = true;
        self.pending = None;
    }

    pub fn expire(&mut self, now: Instant) -> Option<Settlement<H>> {
        if self
            .pending
            .as_ref()
            .is_some_and(|pending| now >= pending.expires_at)
        {
            self.take_cancel("timeout")
        } else {
            None
        }
    }

    fn take_cancel(&mut self, reason: &'static str) -> Option<Settlement<H>> {
        let pending = self.pending.take()?;
        self.record(&pending, reason, false);
        Some(Settlement {
            handle: pending.handle,
            answer: AuthAnswer::Cancel,
        })
    }

    fn selected_matches(&self, pending: &Pending<H>, selected: &SelectedAuthContext) -> bool {
        if selected.profile != pending.profile_instance
            || selected.page != pending.page.get()
            || selected.document != pending.document.get()
            || selected.generation != pending.generation
        {
            return false;
        }
        let Ok(origin) = Origin::parse(&selected.origin) else {
            return false;
        };
        origin == pending.origin
    }

    fn record(&mut self, pending: &Pending<H>, reason: &'static str, granted: bool) {
        self.last = Some(AuthDecision {
            id: pending.id,
            page: pending.page.get(),
            document: pending.document.get(),
            origin: pending.origin.as_str(),
            reason,
            granted,
        });
    }
}

struct Valid {
    origin: Origin,
    scheme: AuthScheme,
}

fn validate(challenge: &Challenge<'_>, transport: Transport<'_>) -> Result<Valid, Refusal> {
    if challenge.is_proxy {
        return Err(Refusal::Proxy);
    }
    if challenge.origin_url.len() > MAX_ORIGIN_BYTES {
        return Err(Refusal::InvalidOrigin);
    }
    // ChromeContentBrowserClientCef::CreateLoginDelegate forwards the native
    // request URL. Reduce it before matching both the document and challenger.
    let origin = Origin::from_url(challenge.origin_url).map_err(|_| Refusal::InvalidOrigin)?;
    match transport {
        Transport::HttpsOnly if origin.scheme().as_str() != "https" => {
            return Err(Refusal::InsecureTransport);
        }
        Transport::LocalFixture { origin: expected }
            if !is_local_fixture_origin(&origin) || origin.as_str().as_str() != expected =>
        {
            return Err(Refusal::NonLocalFixture);
        }
        _ => {}
    }
    let scheme = challenge
        .scheme
        .filter(|scheme| scheme.len() <= 32)
        .and_then(AuthScheme::parse)
        .ok_or(Refusal::UnsupportedScheme)?;
    if challenge.host.is_empty() {
        return Err(Refusal::EmptyHost);
    }
    if !target_matches(&origin, challenge.host, challenge.port) {
        return Err(Refusal::TargetMismatch);
    }
    Ok(Valid { origin, scheme })
}

fn target_matches(origin: &Origin, host: &str, port: i32) -> bool {
    if !(1..=65535).contains(&port) {
        return false;
    }
    let host = host.trim().to_ascii_lowercase();
    if host.is_empty() || host.len() > 253 {
        return false;
    }
    let origin_host = origin.host().as_str();
    let unbracketed = |value: &str| {
        value
            .trim_start_matches('[')
            .trim_end_matches(']')
            .to_owned()
    };
    (host == origin_host || unbracketed(&host) == unbracketed(&origin_host))
        && origin.port() == port as u16
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::{TcpListener, TcpStream};
    use std::sync::{Arc, Mutex};
    use std::thread;
    use std::time::Duration;

    #[derive(Clone, Debug, PartialEq, Eq)]
    enum Call {
        Accept,
        Cancel,
    }

    #[derive(Clone)]
    struct Fake(Arc<Mutex<Vec<Call>>>);

    impl Fake {
        fn new() -> Self {
            Self(Arc::new(Mutex::new(Vec::new())))
        }

        fn calls(&self) -> Vec<Call> {
            self.0.lock().unwrap().clone()
        }
    }

    impl AuthHandle for Fake {
        fn accept(self, _username: &str, _password: &str) {
            self.0.lock().unwrap().push(Call::Accept);
        }

        fn cancel(self) {
            self.0.lock().unwrap().push(Call::Cancel);
        }
    }

    fn origin() -> Origin {
        Origin::from_url("http://127.0.0.1:43119/").unwrap()
    }

    fn challenge() -> Challenge<'static> {
        Challenge {
            origin_url: "http://127.0.0.1:43119/account?view=sign-in",
            is_proxy: false,
            host: "127.0.0.1",
            port: 43119,
            scheme: Some("basic"),
        }
    }

    fn evidence() -> Evidence {
        Evidence::TopDocument {
            document: DocumentId::new(0),
            origin: origin(),
        }
    }

    fn selected() -> SelectedAuthContext {
        SelectedAuthContext {
            profile: 7,
            window: 3,
            page: 11,
            document: 0,
            origin: "http://127.0.0.1:43119".to_owned(),
            generation: 0,
        }
    }

    fn open<H: AuthHandle>(auth: &mut LiveAuth<H>, handle: H) -> AuthView {
        let evidence = Evidence::TopDocument {
            document: auth.document(),
            origin: origin(),
        };
        match auth.open_checked(
            &challenge(),
            evidence,
            Transport::LocalFixture {
                origin: "http://127.0.0.1:43119",
            },
            handle,
            Instant::now(),
        ) {
            Ok(view) => view,
            Err((refusal, _)) => panic!("refused: {}", refusal.as_str()),
        }
    }

    #[test]
    fn accepts_once_and_refuses_a_second_answer() {
        let mut auth = LiveAuth::new(PageId::new(11), 7);
        let handle = Fake::new();
        let view = open(&mut auth, handle.clone());
        assert_eq!(view.origin, "http://127.0.0.1:43119");
        assert_eq!(view.scheme, "basic");

        match auth.answer_checked(
            view.id,
            AuthAnswer::accept("synthetic".to_owned(), "s3cret".to_owned()),
            &selected(),
            Instant::now(),
        ) {
            Ok(settlement) => settlement.settle(),
            Err(refusal) => panic!("refused: {}", refusal.as_str()),
        }
        assert_eq!(handle.calls(), vec![Call::Accept]);

        match auth.answer_checked(
            view.id,
            AuthAnswer::accept("again".to_owned(), "again".to_owned()),
            &selected(),
            Instant::now(),
        ) {
            Err(AnswerRefusal::NoRequest) => {}
            _ => panic!("a second answer must not settle"),
        }
        assert_eq!(handle.calls(), vec![Call::Accept]);
        assert_eq!(
            auth.last().map(|last| (last.reason, last.granted)),
            Some(("accepted", true))
        );
    }

    #[test]
    fn cancellation_settles_exactly_one_callback() {
        let mut auth = LiveAuth::new(PageId::new(11), 7);
        let handle = Fake::new();
        let view = open(&mut auth, handle.clone());
        match auth.answer_checked(view.id, AuthAnswer::Cancel, &selected(), Instant::now()) {
            Ok(settlement) => settlement.settle(),
            Err(refusal) => panic!("refused: {}", refusal.as_str()),
        }
        assert_eq!(handle.calls(), vec![Call::Cancel]);
        assert!(auth.view(Instant::now()).is_none());
        assert_eq!(
            auth.last().map(|last| (last.reason, last.granted)),
            Some(("cancelled", false))
        );
    }

    #[test]
    fn browser_only_evidence_and_url_userinfo_are_refused() {
        let mut auth = LiveAuth::new(PageId::new(11), 7);
        match auth.open_checked(
            &challenge(),
            Evidence::BrowserOnly,
            Transport::LocalFixture {
                origin: "http://127.0.0.1:43119",
            },
            Fake::new(),
            Instant::now(),
        ) {
            Err((Refusal::FrameAuthority, handle)) => handle.cancel(),
            _ => panic!("a browser-only callback has no top-document authority"),
        }
        let page_url = Challenge {
            origin_url: "http://user@127.0.0.1:43119/account",
            ..challenge()
        };
        match auth.open_checked(
            &page_url,
            Evidence::TopDocument {
                document: auth.document(),
                origin: origin(),
            },
            Transport::LocalFixture {
                origin: "http://127.0.0.1:43119",
            },
            Fake::new(),
            Instant::now(),
        ) {
            Err((Refusal::InvalidOrigin, handle)) => handle.cancel(),
            _ => panic!("userinfo cannot be used as origin evidence"),
        }
        assert!(auth.view(Instant::now()).is_none());
    }

    #[test]
    fn production_requires_https_and_the_fixture_is_loopback_only() {
        let mut auth = LiveAuth::new(PageId::new(11), 7);
        match auth.open_checked(
            &challenge(),
            evidence(),
            Transport::HttpsOnly,
            Fake::new(),
            Instant::now(),
        ) {
            Err((Refusal::InsecureTransport, handle)) => handle.cancel(),
            _ => panic!("production must refuse an HTTP credential"),
        }
        let nonlocal = Challenge {
            origin_url: "http://example.test/",
            host: "example.test",
            port: 80,
            ..challenge()
        };
        match auth.open_checked(
            &nonlocal,
            Evidence::TopDocument {
                document: auth.document(),
                origin: Origin::from_url("http://example.test/").unwrap(),
            },
            Transport::LocalFixture {
                origin: "http://example.test",
            },
            Fake::new(),
            Instant::now(),
        ) {
            Err((Refusal::NonLocalFixture, handle)) => handle.cancel(),
            _ => panic!("the fixture transport must be its exact loopback origin"),
        }

        match auth.open_checked(
            &challenge(),
            evidence(),
            Transport::LocalFixture {
                origin: "http://127.0.0.1:43120",
            },
            Fake::new(),
            Instant::now(),
        ) {
            Err((Refusal::NonLocalFixture, handle)) => handle.cancel(),
            _ => panic!("the fixture transport must be its exact origin"),
        }

        let secure = Challenge {
            origin_url: "https://127.0.0.1:43119/",
            host: "127.0.0.1",
            port: 43119,
            ..challenge()
        };
        match auth.open_checked(
            &secure,
            Evidence::TopDocument {
                document: auth.document(),
                origin: Origin::from_url("https://127.0.0.1:43119/").unwrap(),
            },
            Transport::HttpsOnly,
            Fake::new(),
            Instant::now(),
        ) {
            Ok(view) => assert_eq!(view.origin, "https://127.0.0.1:43119"),
            Err((refusal, _)) => panic!("refused: {}", refusal.as_str()),
        }
        auth.dismiss()
            .expect("the secure challenge settles")
            .settle();
    }

    #[test]
    fn proxy_foreign_and_unknown_schemes_are_refused_before_state() {
        let mut auth = LiveAuth::new(PageId::new(11), 7);

        let proxy = Challenge {
            is_proxy: true,
            ..challenge()
        };
        match auth.open_checked(
            &proxy,
            evidence(),
            Transport::LocalFixture {
                origin: "http://127.0.0.1:43119",
            },
            Fake::new(),
            Instant::now(),
        ) {
            Err((Refusal::Proxy, handle)) => {
                let fake = handle;
                fake.cancel();
            }
            _ => panic!("a proxy challenge must be refused"),
        }

        let foreign = challenge();
        match auth.open_checked(
            &foreign,
            Evidence::TopDocument {
                document: auth.document(),
                origin: Origin::from_url("http://127.0.0.1:43120/").unwrap(),
            },
            Transport::LocalFixture {
                origin: "http://127.0.0.1:43119",
            },
            Fake::new(),
            Instant::now(),
        ) {
            Err((Refusal::FrameAuthority, handle)) => handle.cancel(),
            _ => panic!("a foreign challenge must be refused"),
        }

        let ntlm = Challenge {
            scheme: Some("ntlm"),
            ..challenge()
        };
        match auth.open_checked(
            &ntlm,
            evidence(),
            Transport::LocalFixture {
                origin: "http://127.0.0.1:43119",
            },
            Fake::new(),
            Instant::now(),
        ) {
            Err((Refusal::UnsupportedScheme, handle)) => handle.cancel(),
            _ => panic!("an unsupported scheme must be refused"),
        }

        assert!(auth.view(Instant::now()).is_none());
    }

    #[test]
    fn navigation_and_tab_switch_cancel_the_held_callback() {
        let mut auth = LiveAuth::new(PageId::new(11), 7);
        let handle = Fake::new();
        let _view = open(&mut auth, handle.clone());
        auth.document_changed()
            .expect("a navigation settles the request")
            .settle();
        assert_eq!(handle.calls(), vec![Call::Cancel]);
        assert_eq!(auth.last().map(|last| last.reason), Some("navigation"));

        let handle = Fake::new();
        let _view = open(&mut auth, handle.clone());
        auth.dismiss()
            .expect("a selection change settles the request")
            .settle();
        assert_eq!(handle.calls(), vec![Call::Cancel]);
        assert_eq!(auth.last().map(|last| last.reason), Some("selection"));
    }

    #[test]
    fn a_stale_selection_or_document_answer_cancels() {
        let mut auth = LiveAuth::new(PageId::new(11), 7);
        let handle = Fake::new();
        let view = open(&mut auth, handle.clone());
        let mut other = selected();
        other.document = 1;
        match auth.answer_checked(view.id, AuthAnswer::Cancel, &other, Instant::now()) {
            Ok(settlement) => settlement.settle(),
            Err(_) => panic!("a stale answer settles as a cancel"),
        }
        assert_eq!(handle.calls(), vec![Call::Cancel]);
        assert_eq!(auth.last().map(|last| last.reason), Some("stale"));
    }

    #[test]
    fn expiry_cancels_and_empty_credentials_do_not_settle() {
        let mut auth = LiveAuth::new(PageId::new(11), 7);
        let handle = Fake::new();
        let view = open(&mut auth, handle.clone());
        match auth.answer_checked(
            view.id,
            AuthAnswer::accept(String::new(), "s3cret".to_owned()),
            &selected(),
            Instant::now(),
        ) {
            Err(AnswerRefusal::EmptyCredential) => {}
            _ => panic!("an empty username must not settle"),
        }
        assert!(auth.view(Instant::now()).is_some());

        let later = Instant::now() + AUTH_TIMEOUT + Duration::from_secs(1);
        assert!(auth.view(later).is_none());
        auth.expire(later)
            .expect("expiry settles the request")
            .settle();
        assert_eq!(handle.calls(), vec![Call::Cancel]);
    }

    #[test]
    fn overlong_or_control_credentials_do_not_settle() {
        let mut auth = LiveAuth::new(PageId::new(11), 7);
        let view = open(&mut auth, Fake::new());
        for (username, password) in [
            ("x".repeat(MAX_USERNAME_BYTES + 1), "s3cret".to_owned()),
            ("synthetic".to_owned(), "x".repeat(MAX_PASSWORD_BYTES + 1)),
            ("user\nname".to_owned(), "s3cret".to_owned()),
            ("synthetic".to_owned(), "pass\0word".to_owned()),
        ] {
            match auth.answer_checked(
                view.id,
                AuthAnswer::accept(username, password),
                &selected(),
                Instant::now(),
            ) {
                Err(AnswerRefusal::InvalidCredential) => {}
                _ => panic!("an invalid credential must not settle"),
            }
        }
        assert!(auth.view(Instant::now()).is_some());
    }

    #[test]
    fn secrets_and_views_are_redacted() {
        let answer = AuthAnswer::accept("person@example.test".to_owned(), "hunter2".to_owned());
        let debug = format!("{answer:?}");
        assert!(!debug.contains("hunter2"));
        assert!(!debug.contains("person@example.test"));
        assert!(debug.contains("redacted"));

        let mut auth = LiveAuth::new(PageId::new(11), 7);
        let _view = open(&mut auth, Fake::new());
        let last = auth.view(Instant::now()).expect("the request is pending");
        assert!(!format!("{last:?}").contains("hunter2"));
    }

    #[test]
    fn synthetic_loopback_http_fixture_accepts_once() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let (mut first, _) = listener.accept().unwrap();
            let _request = read_request(&mut first);
            first
                .write_all(
                    b"HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm=\"synthetic\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                )
                .unwrap();
            drop(first);

            let (mut second, _) = listener.accept().unwrap();
            let request = read_request(&mut second);
            assert!(request.contains("Authorization: Basic "));
            assert!(request.contains("c3ludGhldGljOnMzY3JldA=="));
            second
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                .unwrap();
        });

        let origin_url = format!("http://{address}/");
        let mut client = TcpStream::connect(address).unwrap();
        client
            .write_all(
                format!("GET /protected HTTP/1.1\r\nHost: {address}\r\nConnection: close\r\n\r\n")
                    .as_bytes(),
            )
            .unwrap();
        let first = read_response(&mut client);
        assert!(first.starts_with("HTTP/1.1 401"));
        assert!(first
            .to_ascii_lowercase()
            .contains("www-authenticate: basic"));

        let mut auth = LiveAuth::new(PageId::new(11), 7);
        let challenge = Challenge {
            origin_url: &origin_url,
            is_proxy: false,
            host: "127.0.0.1",
            port: i32::from(address.port()),
            scheme: Some("basic"),
        };
        let evidence = Evidence::TopDocument {
            document: DocumentId::new(0),
            origin: Origin::from_url(&origin_url).unwrap(),
        };
        let handle = Fake::new();
        let view = match auth.open_checked(
            &challenge,
            evidence,
            Transport::LocalFixture {
                origin: origin_url.trim_end_matches('/'),
            },
            handle.clone(),
            Instant::now(),
        ) {
            Ok(view) => view,
            Err((refusal, _)) => panic!("refused: {}", refusal.as_str()),
        };
        match auth.answer_checked(
            view.id,
            AuthAnswer::accept("synthetic".to_owned(), "s3cret".to_owned()),
            &SelectedAuthContext {
                origin: origin_url.trim_end_matches('/').to_owned(),
                ..selected()
            },
            Instant::now(),
        ) {
            Ok(settlement) => settlement.settle(),
            Err(refusal) => panic!("refused: {}", refusal.as_str()),
        }
        assert_eq!(handle.calls(), vec![Call::Accept]);

        let mut second = TcpStream::connect(address).unwrap();
        second
            .write_all(
                format!(
                    "GET /protected HTTP/1.1\r\nHost: {address}\r\nAuthorization: Basic c3ludGhldGljOnMzY3JldA==\r\nConnection: close\r\n\r\n"
                )
                .as_bytes(),
            )
            .unwrap();
        let second = read_response(&mut second);
        assert!(second.starts_with("HTTP/1.1 200"));
        server.join().unwrap();
    }

    fn read_request(stream: &mut TcpStream) -> String {
        stream
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        let mut bytes = Vec::new();
        let mut chunk = [0u8; 512];
        while !bytes.windows(4).any(|window| window == b"\r\n\r\n") {
            let read = stream.read(&mut chunk).unwrap();
            if read == 0 {
                break;
            }
            bytes.extend_from_slice(&chunk[..read]);
        }
        String::from_utf8_lossy(&bytes).into_owned()
    }

    fn read_response(stream: &mut TcpStream) -> String {
        stream
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        let mut bytes = Vec::new();
        let _ = stream.read_to_end(&mut bytes);
        String::from_utf8_lossy(&bytes).into_owned()
    }
}

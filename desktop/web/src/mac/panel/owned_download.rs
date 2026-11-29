// A thin, bounded CEF frame-owned download adapter. `PanelPage` binds it to
// one app-owned transfer after resolving a current public link reference; no
// agent tool, page path or arbitrary URL reaches it directly.
//
// CEF contract used here (pinned e603d97d / Chromium 156.0.8078.100):
// - `CefFrame::CreateURLRequest` is browser-process, thread-bound, and takes
//   the browser's own request context. It returns the one `CefURLRequest`
//   handle only after `CefBrowserURLRequest::Start()` succeeds.
//   `libcef/browser/frame_host_impl.cc:245-269`.
// - A fresh client is stored with that one request in CEF's immutable
//   `Context`, and every callback uses that context's client:
//   `browser_urlrequest_impl.cc:124-190,513-550`.
// - The C wrapper pointer returned by `CreateURLRequest` is not an identity:
//   `cpptoc_ref_counted.h:25-37` allocates a new wrapper for the same C++ object
//   across a boundary. This adapter therefore uses one private Rust callback
//   capability per request, never raw wrapper addresses. The returned handle is
//   only retained for cancellation and request lifetime.
// - CEF does **not** enforce the document's origin: it sets
//   `request_initiator` to the target URL's origin
//   (`browser_urlrequest_impl.cc:283-285`). This adapter checks the live main
//   frame, the supplied document witness, and the request URL's exact origin
//   before dispatch.
// - Without `ALLOW_STORED_CREDENTIALS`, CEF sets `CredentialsMode::kOmit`
//   (`libcef/common/request_impl.cc:489-491`): no cookies, auth tokens or
//   response cookie persistence. This adapter never sets that flag.
// - `STOP_ON_REDIRECT` makes a 3xx a `UR_CANCELED` / `ERR_ABORTED` result
//   with no data or progress (`tests/ceftests/urlrequest_unittest.cc:1726-1759`);
//   `NO_RETRY_ON_5XX` prevents SimpleURLLoader retries
//   (`browser_urlrequest_impl.cc:375-382`).
// - Authentication is denied, not forwarded. Returning true and cancelling
//   the `CefAuthCallback` keeps CEF's login delegate from falling through to
//   `CefRequestHandler` (`login_delegate.cc:70-110`).
//
// The adapter is deliberately narrow:
// - input is an already assembled same-origin `RequestPlan`, an exact live
//   main-frame/document witness, an app-owned exclusive staging handle, and
//   bounded limits with a known authorized byte count;
// - it builds one GET request with the CEF binding's redirect/no-retry flags,
//   no headers, no referrer, no body, no custom request context;
// - it requires a real 200, `Content-Disposition: attachment`, non-active MIME,
//   a known Content-Length equal to the authorized size, and no cache hit;
// - it writes only to the supplied staging file, checks the same inode and
//   owner-only mode before completion, and removes only that stamped staging
//   file on failure/cancel/expiry;
// - it never starts a request without an exact live main-frame witness.
//
// Signed Mac fixture observed at 09e725158 (`download-client-mac.log`):
// - loopback page + `/safe.bin`: 200, attachment, known length, no
//   cookie/auth/redirect; one callback capability, chunks sum to size,
//   0600/regular/exact, no RequestHandler auth call;
// - 302: `UR_CANCELED`, `ERR_ABORTED`, no data/progress, no staging;
// - 401 Basic: client denial, no credential prompt/fallback, failure;
// - wrong-size body: failure and no artifact;
// - navigation and close: parent cancellation, no completion.
// A chunked/no-length, cached, inline/no-disposition, HTML or short/long body
// still needs the same fixture before a production release.

#![allow(
    dead_code,
    reason = "the parent may not read every pathless adapter view yet; its state and staging checks are tested"
)]

use super::files::TransferFailure;
use super::live_files::StopReason;
use super::prompts::{DocumentId, PageId};
use crate::panel_rules::site;
use cef::*;
use std::fs::File;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use threadbear_core::private_file::{self, FileStamp};

pub(crate) const MAX_URL_BYTES: usize = 4096;
pub(crate) const MAX_ORIGIN_BYTES: usize = 2048;
pub(crate) const MAX_STAGING_NAME_BYTES: usize = 128;

/// Use CEF's generated binding constants, not duplicate numeric flags here.
fn required_flags() -> i32 {
    use cef::sys::cef_urlrequest_flags_t as F;
    ((F::UR_FLAG_STOP_ON_REDIRECT | F::UR_FLAG_NO_RETRY_ON_5XX).0) as i32
}

fn allow_stored_credentials_flag() -> i32 {
    cef::sys::cef_urlrequest_flags_t::UR_FLAG_ALLOW_STORED_CREDENTIALS.0 as i32
}

fn no_download_data_flag() -> i32 {
    cef::sys::cef_urlrequest_flags_t::UR_FLAG_NO_DOWNLOAD_DATA.0 as i32
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum PlanRefusal {
    Empty,
    TooLong,
    NotHttp,
    BadPort,
    HasFragment,
    HasUserinfo,
    HasControl,
    NoDocumentOrigin,
    CrossOrigin,
}

impl PlanRefusal {
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::Empty => "the download address is empty",
            Self::TooLong => "the download address is too long",
            Self::NotHttp => "only an http or https page link can be requested",
            Self::BadPort => "the download address has an invalid port",
            Self::HasFragment => "a download address with a fragment is not supported",
            Self::HasUserinfo => "a download address with credentials is not supported",
            Self::HasControl => "the download address contains control characters",
            Self::NoDocumentOrigin => "the page has no web origin",
            Self::CrossOrigin => "the link is not on the page's origin",
        }
    }
}

/// The app-authorized request. It is assembled by the parent; this module
/// neither discovers links nor accepts an arbitrary URL from a page/tool.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct RequestPlan {
    url: String,
    origin: String,
    flags: i32,
    method: &'static str,
    headers_empty: bool,
    frame_associated: bool,
}

impl RequestPlan {
    pub(crate) fn for_exposed_link(
        link_url: &str,
        document_url: &str,
    ) -> Result<Self, PlanRefusal> {
        let link_url = clean_link(link_url)?;
        let document_origin = site(document_url).ok_or(PlanRefusal::NoDocumentOrigin)?;
        if document_origin.len() > MAX_ORIGIN_BYTES {
            return Err(PlanRefusal::TooLong);
        }
        let origin = site(&link_url).ok_or(PlanRefusal::NotHttp)?;
        if origin != document_origin {
            return Err(PlanRefusal::CrossOrigin);
        }
        if origin.len() > MAX_ORIGIN_BYTES {
            return Err(PlanRefusal::TooLong);
        }
        Ok(Self {
            url: link_url,
            origin,
            flags: required_flags(),
            method: "GET",
            headers_empty: true,
            frame_associated: true,
        })
    }

    pub(crate) fn url(&self) -> &str {
        &self.url
    }

    pub(crate) fn origin(&self) -> &str {
        &self.origin
    }

    pub(crate) fn flags(&self) -> i32 {
        self.flags
    }

    pub(crate) const fn method(&self) -> &'static str {
        self.method
    }

    pub(crate) const fn headers_empty(&self) -> bool {
        self.headers_empty
    }

    pub(crate) const fn frame_associated(&self) -> bool {
        self.frame_associated
    }

    pub(crate) fn is_transport_safe(&self) -> bool {
        self.flags == required_flags()
            && self.flags & allow_stored_credentials_flag() == 0
            && self.flags & no_download_data_flag() == 0
            && self.method == "GET"
            && self.headers_empty
            && self.frame_associated
    }
}

fn clean_link(raw: &str) -> Result<String, PlanRefusal> {
    if raw.is_empty() {
        return Err(PlanRefusal::Empty);
    }
    if raw.len() > MAX_URL_BYTES {
        return Err(PlanRefusal::TooLong);
    }
    if raw.chars().any(|ch| ch.is_control()) {
        return Err(PlanRefusal::HasControl);
    }
    if raw.chars().any(char::is_whitespace) {
        return Err(PlanRefusal::HasControl);
    }
    if raw.contains('#') {
        return Err(PlanRefusal::HasFragment);
    }
    if raw.contains('\\') || has_userinfo(raw) {
        return Err(PlanRefusal::HasUserinfo);
    }
    if site(raw).is_none() {
        return Err(PlanRefusal::NotHttp);
    }
    if !valid_port(raw) {
        return Err(PlanRefusal::BadPort);
    }
    Ok(raw.to_owned())
}

fn has_userinfo(raw: &str) -> bool {
    raw.split_once("://")
        .and_then(|(_, rest)| rest.split(['/', '?']).next())
        .is_some_and(|authority| authority.contains('@'))
}

fn valid_port(raw: &str) -> bool {
    let Some((_, rest)) = raw.split_once("://") else {
        return false;
    };
    let authority = rest.split(['/', '?']).next().unwrap_or("");
    let authority = authority.rsplit('@').next().unwrap_or(authority);
    let port = if let Some(after_bracket) = authority.strip_prefix('[') {
        let Some((_, after)) = after_bracket.split_once(']') else {
            return false;
        };
        if after.is_empty() {
            return true;
        }
        let Some(port) = after.strip_prefix(':') else {
            return false;
        };
        port
    } else {
        if authority.matches(':').count() > 1 {
            return false;
        }
        match authority.rsplit_once(':') {
            Some((_, port)) => port,
            None => "",
        }
    };
    port.is_empty() || (port.chars().all(|ch| ch.is_ascii_digit()) && port.parse::<u16>().is_ok())
}

/// The parent's exact current main-frame/document witness. CEF has no
/// document id on `CefURLRequest`, so page/document and frame identity are
/// carried from the parent's existing file state and checked at dispatch.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct DocumentWitness {
    page: PageId,
    document: DocumentId,
    frame_identifier: String,
    document_url: String,
}

impl DocumentWitness {
    pub(crate) fn new(
        page: PageId,
        document: DocumentId,
        frame_identifier: &str,
        document_url: &str,
    ) -> Result<Self, StartRefusal> {
        let frame_identifier = bounded_text(frame_identifier, 256, false)?;
        let document_url = bounded_text(document_url, MAX_URL_BYTES, false)?;
        Ok(Self {
            page,
            document,
            frame_identifier,
            document_url,
        })
    }
}

/// Bounded, app-authorized limits. An exact fixture passes `expected_bytes`
/// and keeps the old positive/negative checks; a production exposed link
/// passes `None`, so the first response's own `Content-Length` (or its
/// matching progress total) becomes the exact size. `max_bytes` is always the
/// app-owned hard cap and a response over it is refused.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Limits {
    pub expected_bytes: Option<u64>,
    pub max_bytes: u64,
    pub max_name_chars: usize,
    pub ttl: Duration,
}

impl Limits {
    /// Exact fixture path: the response must declare and deliver this size.
    pub(crate) fn new(
        expected_bytes: u64,
        max_bytes: u64,
        max_name_chars: usize,
        ttl: Duration,
    ) -> Result<Self, StartRefusal> {
        if expected_bytes == 0
            || max_bytes < expected_bytes
            || !(1..=255).contains(&max_name_chars)
            || ttl.is_zero()
        {
            return Err(StartRefusal::BadLimits);
        }
        Ok(Self {
            expected_bytes: Some(expected_bytes),
            max_bytes,
            max_name_chars,
            ttl,
        })
    }

    /// Production path: the first response fixes the exact size, within the
    /// app-owned cap. Unknown or ambiguous response lengths are refused.
    pub(crate) fn bounded(
        max_bytes: u64,
        max_name_chars: usize,
        ttl: Duration,
    ) -> Result<Self, StartRefusal> {
        if max_bytes == 0 || !(1..=255).contains(&max_name_chars) || ttl.is_zero() {
            return Err(StartRefusal::BadLimits);
        }
        Ok(Self {
            expected_bytes: None,
            max_bytes,
            max_name_chars,
            ttl,
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum StartRefusal {
    NotLiveMainFrame,
    WrongFrame,
    WrongOrigin,
    UnsafePlan,
    BadWitness,
    BadLimits,
    RequestUnavailable,
    EarlyFailure,
}

impl StartRefusal {
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::NotLiveMainFrame => "the page is no longer a live main frame",
            Self::WrongFrame => "the frame does not match the document witness",
            Self::WrongOrigin => "the frame and request are not on one origin",
            Self::UnsafePlan => "the request plan has unsafe transport flags",
            Self::BadWitness => "the document witness is invalid",
            Self::BadLimits => "the download limits are invalid",
            Self::RequestUnavailable => "CEF did not create the request",
            Self::EarlyFailure => "the request failed before start returned",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum StagingRefusal {
    BadName,
    Unavailable,
}

impl StagingRefusal {
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::BadName => "the staging name is not one safe component",
            Self::Unavailable => "the private staging file is unavailable",
        }
    }
}

/// One app-owned private `.partial`. The caller supplies a private directory
/// and a single app-generated name; the adapter never takes a destination
/// from the page or a URL.
pub(crate) struct Staging {
    file: Option<File>,
    path: PathBuf,
    stamp: FileStamp,
    bytes: u64,
    name: String,
    mime: String,
    cleanup: bool,
}

impl Staging {
    pub(crate) fn create(dir: &Path, name: &str) -> Result<Self, StagingRefusal> {
        if !safe_staging_name(name) {
            return Err(StagingRefusal::BadName);
        }
        let path = dir.join(name);
        let file =
            private_file::create_exclusive(&path).map_err(|_| StagingRefusal::Unavailable)?;
        let stamp = FileStamp::of(&file).map_err(|_| StagingRefusal::Unavailable)?;
        Ok(Self {
            file: Some(file),
            path,
            stamp,
            bytes: 0,
            name: "download".to_owned(),
            mime: String::new(),
            cleanup: true,
        })
    }

    fn write_all(&mut self, data: &[u8]) -> Result<(), TransferFailure> {
        let next = self
            .bytes
            .checked_add(data.len() as u64)
            .ok_or(TransferFailure::TooLarge)?;
        let file = self.file.as_mut().ok_or(TransferFailure::Disk)?;
        file.write_all(data).map_err(|_| TransferFailure::Disk)?;
        self.bytes = next;
        Ok(())
    }

    fn set_name(&mut self, name: String, mime: String) {
        self.name = name;
        self.mime = mime;
    }

    fn verify(&self, expected: u64) -> Result<(), TransferFailure> {
        if self.bytes != expected {
            return Err(TransferFailure::Interrupted);
        }
        let file = self.file.as_ref().ok_or(TransferFailure::Disk)?;
        file.sync_all().map_err(|_| TransferFailure::Disk)?;
        let now = FileStamp::of(file).map_err(|_| TransferFailure::Disk)?;
        if !now.same_file(&self.stamp) || now.len() != expected {
            return Err(TransferFailure::Disk);
        }
        let parent = self.path.parent().ok_or(TransferFailure::Disk)?;
        private_file::private_dir(parent).map_err(|_| TransferFailure::Disk)?;
        let path_stamp = FileStamp::of_path(&self.path).map_err(|_| TransferFailure::Disk)?;
        if !path_stamp.same_file(&self.stamp) || path_stamp.len() != expected {
            return Err(TransferFailure::Disk);
        }
        let check = private_file::preflight_write(&self.path).map_err(|_| TransferFailure::Disk)?;
        let check_stamp = FileStamp::of(&check).map_err(|_| TransferFailure::Disk)?;
        if !check_stamp.same_file(&self.stamp) || check_stamp.len() != expected {
            return Err(TransferFailure::Disk);
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let mode = check.metadata().map_err(|_| TransferFailure::Disk)?;
            if mode.permissions().mode() & 0o077 != 0 {
                return Err(TransferFailure::Disk);
            }
        }
        Ok(())
    }

    fn finish(mut self, expected: u64) -> Result<StagedArtifact, TransferFailure> {
        self.verify(expected)?;
        self.cleanup = false;
        let file = self.file.take().ok_or(TransferFailure::Disk)?;
        Ok(StagedArtifact {
            file: Some(file),
            path: self.path.clone(),
            stamp: self.stamp,
            name: self.name.clone(),
            mime: self.mime.clone(),
            bytes: expected,
            cleanup: true,
        })
    }
}

impl Drop for Staging {
    fn drop(&mut self) {
        if !self.cleanup {
            return;
        }
        if let Some(file) = self.file.take() {
            drop(file);
        }
        let _ = private_file::remove_if_same(&self.path, self.stamp);
    }
}

/// A completed, verified private staging file. It is pathless to the page and
/// to Browser-facing views; the app-owned store may finalize it no-replace
/// and then drop this handle.
pub(crate) struct StagedArtifact {
    file: Option<File>,
    path: PathBuf,
    stamp: FileStamp,
    name: String,
    mime: String,
    bytes: u64,
    cleanup: bool,
}

impl StagedArtifact {
    pub(crate) fn path(&self) -> &Path {
        &self.path
    }

    pub(crate) fn stamp(&self) -> FileStamp {
        self.stamp
    }

    pub(crate) fn name(&self) -> &str {
        &self.name
    }

    pub(crate) fn mime(&self) -> &str {
        &self.mime
    }

    pub(crate) const fn bytes(&self) -> u64 {
        self.bytes
    }
}

impl Drop for StagedArtifact {
    fn drop(&mut self) {
        if !self.cleanup {
            return;
        }
        if let Some(file) = self.file.take() {
            drop(file);
        }
        let _ = private_file::remove_if_same(&self.path, self.stamp);
    }
}

fn safe_staging_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= MAX_STAGING_NAME_BYTES
        && name != "."
        && name != ".."
        && !name.contains('/')
        && !name.contains('\\')
        && !name.chars().any(char::is_control)
}

fn bounded_text(raw: &str, max: usize, allow_empty: bool) -> Result<String, StartRefusal> {
    if raw.len() > max || raw.chars().any(char::is_control) || (!allow_empty && raw.is_empty()) {
        return Err(StartRefusal::BadWitness);
    }
    Ok(raw.to_owned())
}

/// A response as read on the originating callback thread. Strings are owned
/// so the state machine is independent of a `CefResponse` lifetime.
#[derive(Clone, Debug, PartialEq, Eq)]
struct ResponseEvidence {
    status: i32,
    url: String,
    mime: String,
    disposition: String,
    content_length: Result<Option<u64>, ()>,
    cached: bool,
}

/// One opaque capability allocated for exactly one Rust request/client pair.
/// It is never created by a caller and never crosses a CEF boundary. The byte
/// keeps each allocation distinct even for zero-sized-type optimizations.
struct CallbackCapability {
    _private: u8,
}

fn callback_capability() -> Arc<CallbackCapability> {
    Arc::new(CallbackCapability { _private: 0 })
}

/// The state behind one request. It is deliberately separate from the CEF
/// client so the gates and byte accounting can be tested without CEF.
struct Inner {
    url: String,
    origin: String,
    expected: Option<u64>,
    max: u64,
    max_name_chars: usize,
    deadline: Instant,
    phase: Phase,
    callback: Arc<CallbackCapability>,
    response_checked: bool,
    total: Option<u64>,
    last_progress: u64,
    bytes: u64,
    staging: Option<Staging>,
    completed: Option<StagedArtifact>,
    failure: Option<TransferFailure>,
    cancel: Option<StopReason>,
    /// Fixture-only observation: which finite gate failed. Never a value.
    observe: bool,
    gate: Option<&'static str>,
    failure_gate: Option<&'static str>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Phase {
    Awaiting,
    Active,
    Completed,
    Failed,
    Cancelled,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum CallbackStep {
    Ignore,
    Go,
}

impl Inner {
    fn new(
        url: String,
        origin: String,
        limits: Limits,
        staging: Staging,
        now: Instant,
        callback: Arc<CallbackCapability>,
        observe: bool,
    ) -> Self {
        Self {
            url,
            origin,
            expected: limits.expected_bytes,
            max: limits.max_bytes,
            max_name_chars: limits.max_name_chars,
            deadline: now + limits.ttl,
            phase: Phase::Awaiting,
            callback,
            response_checked: false,
            total: None,
            last_progress: 0,
            bytes: 0,
            staging: Some(staging),
            completed: None,
            failure: None,
            cancel: None,
            observe,
            gate: None,
            failure_gate: None,
        }
    }

    fn note(&mut self, gate: &'static str) {
        if self.observe {
            self.gate = Some(gate);
        }
    }

    fn failure_gate(&self) -> Option<&'static str> {
        self.failure_gate
    }

    /// The sole callback identity this request accepts. A cloned or stale CEF
    /// client still points at its own state; it cannot enter this request.
    fn accepts(&self, callback: &Arc<CallbackCapability>) -> bool {
        Arc::ptr_eq(&self.callback, callback)
    }

    fn status(&self) -> OwnedStatus {
        match self.phase {
            Phase::Awaiting => OwnedStatus::Awaiting,
            Phase::Active => OwnedStatus::Active,
            Phase::Completed => OwnedStatus::Completed,
            Phase::Failed => {
                OwnedStatus::Failed(self.failure.unwrap_or(TransferFailure::Interrupted))
            }
            Phase::Cancelled => {
                OwnedStatus::Cancelled(self.cancel.unwrap_or(StopReason::PageClosed))
            }
        }
    }

    fn begin(&mut self) -> CallbackStep {
        if matches!(
            self.phase,
            Phase::Completed | Phase::Failed | Phase::Cancelled
        ) {
            return CallbackStep::Ignore;
        }
        if self.phase == Phase::Awaiting {
            self.phase = Phase::Active;
        }
        CallbackStep::Go
    }

    fn fail(&mut self, failure: TransferFailure) -> bool {
        if matches!(
            self.phase,
            Phase::Completed | Phase::Failed | Phase::Cancelled
        ) {
            return false;
        }
        self.phase = Phase::Failed;
        self.failure = Some(failure);
        self.failure_gate = if self.observe { self.gate.take() } else { None };
        self.staging.take();
        false
    }

    fn cancel(&mut self, reason: StopReason) -> bool {
        if matches!(
            self.phase,
            Phase::Completed | Phase::Failed | Phase::Cancelled
        ) {
            return false;
        }
        self.phase = Phase::Cancelled;
        self.cancel = Some(reason);
        self.staging.take();
        true
    }

    fn check_response(
        &mut self,
        evidence: &ResponseEvidence,
        total_hint: Option<u64>,
    ) -> Result<(), TransferFailure> {
        if evidence.cached || evidence.status != 200 {
            self.note("response_status");
            return Err(TransferFailure::Unsupported);
        }
        if evidence.url != self.url || site(&evidence.url).as_deref() != Some(self.origin.as_str())
        {
            self.note("response_url");
            return Err(TransferFailure::Unsupported);
        }
        let Some(name) = attachment_name(&evidence.disposition, self.max_name_chars) else {
            self.note("disposition");
            return Err(TransferFailure::Unsupported);
        };
        if active_mime(&evidence.mime) {
            self.note("mime");
            return Err(TransferFailure::Unsupported);
        }
        let header_total = match evidence.content_length.as_ref() {
            Ok(total) => total.to_owned(),
            Err(()) => {
                self.note("length_header");
                return Err(TransferFailure::Unsupported);
            }
        };
        // The first response's own Content-Length is the only production
        // authorization. A progress total may corroborate it, never replace
        // it; no header is an unknown length and is refused.
        let Some(total) = header_total else {
            self.note("length_unknown");
            return Err(TransferFailure::Unsupported);
        };
        if total_hint.is_some_and(|hint| hint != total) {
            self.note("length_hint");
            return Err(TransferFailure::Interrupted);
        }
        if total == 0 || total > self.max {
            self.note(if total > self.max {
                "length_cap"
            } else {
                "length_zero"
            });
            return Err(if total > self.max {
                TransferFailure::TooLarge
            } else {
                TransferFailure::Unsupported
            });
        }
        if self.expected.is_some_and(|expected| total != expected) {
            self.note("length_expected");
            return Err(TransferFailure::Interrupted);
        }
        if self.total.is_some_and(|known| known != total) {
            self.note("length_changed");
            return Err(TransferFailure::Interrupted);
        }
        if let Some(staging) = self.staging.as_mut() {
            staging.set_name(name, evidence.mime.clone());
        }
        self.expected = Some(total);
        self.total = Some(total);
        self.response_checked = true;
        Ok(())
    }

    fn progress(&mut self, evidence: &ResponseEvidence, current: i64, total: i64) -> bool {
        match self.begin() {
            CallbackStep::Ignore => return false,
            CallbackStep::Go => {}
        }
        let total = (total >= 0).then_some(total as u64);
        if !self.response_checked {
            if let Err(failure) = self.check_response(evidence, total) {
                self.fail(failure);
                return true;
            }
        } else if let Some(known) = self.total {
            if let Some(total) = total {
                if total != known {
                    self.note("progress_total");
                    self.fail(TransferFailure::Interrupted);
                    return true;
                }
            }
        }
        let Some(current) = (current >= 0).then_some(current as u64) else {
            self.note("progress_current");
            self.fail(TransferFailure::Interrupted);
            return true;
        };
        if current < self.last_progress || self.total.is_some_and(|expected| current > expected) {
            self.note("progress_order");
            self.fail(TransferFailure::Interrupted);
            return true;
        }
        self.last_progress = current;
        false
    }

    fn data(&mut self, evidence: &ResponseEvidence, data: &[u8]) -> bool {
        match self.begin() {
            CallbackStep::Ignore => return false,
            CallbackStep::Go => {}
        }
        if !self.response_checked {
            if let Err(failure) = self.check_response(evidence, None) {
                self.fail(failure);
                return true;
            }
        }
        let Some(next) = self.bytes.checked_add(data.len() as u64) else {
            self.note("bytes_cap");
            self.fail(TransferFailure::TooLarge);
            return true;
        };
        if self.expected.is_some_and(|expected| next > expected) || next > self.max {
            self.note("bytes_cap");
            self.fail(TransferFailure::TooLarge);
            return true;
        }
        if let Some(staging) = self.staging.as_mut() {
            if let Err(failure) = staging.write_all(data) {
                self.note("staging_write");
                self.fail(failure);
                return true;
            }
        } else {
            self.note("staging_missing");
            self.fail(TransferFailure::Disk);
            return true;
        }
        self.bytes = next;
        false
    }

    fn complete(
        &mut self,
        evidence: &ResponseEvidence,
        status: UrlrequestStatus,
        error: Errorcode,
    ) -> bool {
        match self.begin() {
            CallbackStep::Ignore => return false,
            CallbackStep::Go => {}
        }
        if status == UrlrequestStatus::SUCCESS && error == Errorcode::NONE {
            if !self.response_checked {
                if let Err(failure) = self.check_response(evidence, None) {
                    self.fail(failure);
                    return false;
                }
            }
            if evidence.cached {
                self.note("cache");
                self.fail(TransferFailure::Unsupported);
                return false;
            }
            let Some(expected) = self.expected else {
                self.note("length_unknown");
                self.fail(TransferFailure::Unsupported);
                return false;
            };
            if self.bytes != expected || self.total != Some(expected) {
                self.note("terminal_length");
                self.fail(TransferFailure::Interrupted);
                return false;
            }
            let Some(staging) = self.staging.take() else {
                self.note("staging_missing");
                self.fail(TransferFailure::Disk);
                return false;
            };
            match staging.finish(expected) {
                Ok(artifact) => {
                    self.completed = Some(artifact);
                    self.phase = Phase::Completed;
                }
                Err(failure) => {
                    self.note(if failure == TransferFailure::Interrupted {
                        "staging_length"
                    } else {
                        "staging_finish"
                    });
                    self.phase = Phase::Failed;
                    self.failure = Some(failure);
                    self.failure_gate = if self.observe { self.gate.take() } else { None };
                }
            }
            return false;
        }
        if status == UrlrequestStatus::CANCELED {
            self.note("terminal_canceled");
            self.fail(TransferFailure::Interrupted);
        } else {
            self.note("terminal_status");
            self.fail(TransferFailure::Network);
        }
        false
    }

    fn expire(&mut self, now: Instant) -> bool {
        if now < self.deadline {
            return false;
        }
        self.cancel(StopReason::Expired)
    }

    fn take_completed(&mut self) -> Option<StagedArtifact> {
        if self.phase != Phase::Completed {
            return None;
        }
        self.completed.take()
    }
}

/// A status view with no path. The app-owned store gets the artifact only via
/// `take_completed`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum OwnedStatus {
    Awaiting,
    Active,
    Completed,
    Failed(TransferFailure),
    Cancelled(StopReason),
}

/// The parent's handle to one request. It cancels at most once and never
/// exposes a destination.
pub(crate) struct OwnedDownload {
    state: Arc<Mutex<Inner>>,
    request: Option<Urlrequest>,
}

impl OwnedDownload {
    pub(crate) fn status(&self) -> OwnedStatus {
        match self.state.lock() {
            Ok(state) => state.status(),
            Err(_) => OwnedStatus::Failed(TransferFailure::Interrupted),
        }
    }

    pub(crate) fn take_completed(&self) -> Option<StagedArtifact> {
        let mut state = self.state.lock().ok()?;
        state.take_completed()
    }

    /// The bounded name and exact byte count of a completed artifact, without
    /// taking it. The app's status view needs these; only `take_completed`
    /// moves the file into the private store.
    pub(crate) fn completed_view(&self) -> Option<(u64, String)> {
        let state = self.state.lock().ok()?;
        let artifact = state.completed.as_ref()?;
        Some((artifact.bytes(), artifact.name().to_owned()))
    }

    pub(crate) fn failure_gate(&self) -> Option<&'static str> {
        self.state.lock().ok()?.failure_gate()
    }

    pub(crate) fn cancel(&mut self, reason: StopReason) -> bool {
        let changed = match self.state.lock() {
            Ok(mut state) => state.cancel(reason),
            Err(_) => false,
        };
        if !changed {
            return false;
        }
        if let Some(request) = self.request.take() {
            request.cancel();
        }
        true
    }

    pub(crate) fn expire(&mut self, now: Instant) -> bool {
        let changed = match self.state.lock() {
            Ok(mut state) => state.expire(now),
            Err(_) => false,
        };
        if !changed {
            return false;
        }
        if let Some(request) = self.request.take() {
            request.cancel();
        }
        true
    }
}

impl Drop for OwnedDownload {
    fn drop(&mut self) {
        let _ = self.cancel(StopReason::PageClosed);
    }
}

struct FrameFacts<'a> {
    valid: bool,
    main: bool,
    identifier: &'a str,
    url: &'a str,
}

fn validate_start(
    plan: &RequestPlan,
    witness: &DocumentWitness,
    limits: &Limits,
    facts: &FrameFacts<'_>,
) -> Result<(), StartRefusal> {
    if !facts.valid || !facts.main {
        return Err(StartRefusal::NotLiveMainFrame);
    }
    if facts.identifier != witness.frame_identifier {
        return Err(StartRefusal::WrongFrame);
    }
    if site(facts.url).as_deref() != Some(plan.origin())
        || site(&witness.document_url).as_deref() != Some(plan.origin())
    {
        return Err(StartRefusal::WrongOrigin);
    }
    if !plan.is_transport_safe() {
        return Err(StartRefusal::UnsafePlan);
    }
    match limits.expected_bytes {
        Some(expected) => {
            Limits::new(
                expected,
                limits.max_bytes,
                limits.max_name_chars,
                limits.ttl,
            )?;
        }
        None => {
            Limits::bounded(limits.max_bytes, limits.max_name_chars, limits.ttl)?;
        }
    }
    Ok(())
}

/// Start exactly one request on the exact live main frame. The caller must
/// already own the staging handle and must hold the frame/document witness.
pub(crate) fn start(
    frame: &mut Frame,
    plan: RequestPlan,
    witness: DocumentWitness,
    staging: Staging,
    limits: Limits,
    now: Instant,
    observe: bool,
) -> Result<OwnedDownload, StartRefusal> {
    let identifier = CefString::from(&frame.identifier()).to_string();
    let frame_url = CefString::from(&frame.url()).to_string();
    let facts = FrameFacts {
        valid: frame.is_valid() == 1,
        main: frame.is_main() == 1,
        identifier: &identifier,
        url: &frame_url,
    };
    validate_start(&plan, &witness, &limits, &facts)?;

    let mut request = request_create().ok_or(StartRefusal::RequestUnavailable)?;
    request.set_url(Some(&CefString::from(plan.url())));
    request.set_method(Some(&CefString::from("GET")));
    request.set_flags(required_flags());

    let canonical_url = CefString::from(&request.url()).to_string();
    if canonical_url.len() > MAX_URL_BYTES
        || site(&canonical_url).as_deref() != Some(plan.origin())
        || request.flags() != required_flags()
        || CefString::from(&request.method()).to_string() != "GET"
        || request.post_data().is_some()
    {
        return Err(StartRefusal::UnsafePlan);
    }

    let callback = callback_capability();
    let inner = Arc::new(Mutex::new(Inner::new(
        canonical_url,
        plan.origin().to_owned(),
        limits,
        staging,
        now,
        callback.clone(),
        observe,
    )));
    let mut client = DownloadClient::new(inner.clone(), callback);
    let Some(request_handle) = frame.create_urlrequest(Some(&mut request), Some(&mut client))
    else {
        if let Ok(mut state) = inner.lock() {
            state.note("create");
            state.fail(TransferFailure::Interrupted);
        }
        return Err(StartRefusal::RequestUnavailable);
    };

    // The returned handle is used only to cancel and to keep the CEF request
    // alive. Callback identity is the private capability inside `inner`.
    let failed_early = match inner.lock() {
        Ok(state) => matches!(state.phase, Phase::Failed | Phase::Cancelled),
        Err(_) => true,
    };
    if failed_early {
        request_handle.cancel();
        return Err(StartRefusal::EarlyFailure);
    }
    Ok(OwnedDownload {
        state: inner,
        request: Some(request_handle),
    })
}

fn response_evidence(request: &Urlrequest) -> Option<ResponseEvidence> {
    let response = request.response()?;
    let url = CefString::from(&response.url()).to_string();
    let mime = CefString::from(&response.mime_type()).to_string();
    let disposition_name = CefString::from("Content-Disposition");
    let disposition =
        CefString::from(&response.header_by_name(Some(&disposition_name))).to_string();
    let length_name = CefString::from("Content-Length");
    let length = CefString::from(&response.header_by_name(Some(&length_name))).to_string();
    Some(ResponseEvidence {
        status: response.status(),
        url,
        mime,
        disposition,
        content_length: parse_length(&length),
        cached: request.response_was_cached() == 1,
    })
}

fn parse_length(raw: &str) -> Result<Option<u64>, ()> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Ok(None);
    }
    raw.parse::<u64>().map(Some).map_err(|_| ())
}

pub(crate) fn active_mime(raw: &str) -> bool {
    let mime = raw
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    matches!(
        mime.as_str(),
        "text/html" | "application/xhtml+xml" | "image/svg+xml"
    )
}

/// Require a real `Content-Disposition: attachment`, take only a bounded
/// display name, and never join a path.
fn attachment_name(raw: &str, max_chars: usize) -> Option<String> {
    let mut pieces = raw.split(';');
    if !pieces.next()?.trim().eq_ignore_ascii_case("attachment") {
        return None;
    }
    let mut filename = None;
    for piece in pieces {
        let (name, value) = piece.split_once('=')?;
        if name.trim().eq_ignore_ascii_case("filename") {
            filename = Some(value.trim().trim_matches('"'));
        }
    }
    Some(display_name(filename.unwrap_or("download"), max_chars))
}

fn display_name(raw: &str, max_chars: usize) -> String {
    let base = raw.rsplit(['/', '\\']).next().unwrap_or("").trim();
    let mut out = String::new();
    for (taken, ch) in base.chars().enumerate() {
        if taken >= max_chars {
            break;
        }
        out.push(if ch.is_control() { ' ' } else { ch });
    }
    let out = out.trim();
    if out.is_empty() || out == "." || out == ".." {
        "download".to_owned()
    } else {
        out.to_owned()
    }
}

wrap_urlrequest_client! {
    struct DownloadClient {
        state: Arc<Mutex<Inner>>,
        callback: Arc<CallbackCapability>,
    }

    impl UrlrequestClient {
        fn on_request_complete(&self, request: Option<&mut Urlrequest>) {
            let Some(request) = request else {
                self.null_request();
                return;
            };
            let status = request.request_status();
            let error = request.request_error();
            let Some(evidence) = response_evidence(request) else {
                if let Some(mut state) = self.accepted_state() {
                    state.note("response_missing");
                    state.fail(TransferFailure::Network);
                }
                return;
            };
            if let Some(mut state) = self.accepted_state() {
                state.complete(&evidence, status, error);
            }
        }

        fn on_download_progress(
            &self,
            request: Option<&mut Urlrequest>,
            current: i64,
            total: i64,
        ) {
            let Some(request) = request else {
                self.null_request();
                return;
            };
            let Some(evidence) = response_evidence(request) else {
                if let Some(mut state) = self.accepted_state() {
                    state.note("response_missing");
                    state.fail(TransferFailure::Network);
                }
                let request = request.clone();
                request.cancel();
                return;
            };
            let cancel = match self.accepted_state() {
                Some(mut state) => state.progress(&evidence, current, total),
                None => false,
            };
            if cancel {
                let request = request.clone();
                request.cancel();
            }
        }

        fn on_download_data(
            &self,
            request: Option<&mut Urlrequest>,
            data: *const u8,
            data_length: usize,
        ) {
            let Some(request) = request else {
                self.null_request();
                return;
            };
            if data_length > 0 && data.is_null() {
                if let Some(mut state) = self.accepted_state() {
                    state.note("null_data");
                    state.fail(TransferFailure::Interrupted);
                }
                let request = request.clone();
                request.cancel();
                return;
            }
            let Some(evidence) = response_evidence(request) else {
                if let Some(mut state) = self.accepted_state() {
                    state.note("response_missing");
                    state.fail(TransferFailure::Network);
                }
                let request = request.clone();
                request.cancel();
                return;
            };
            let data = if data_length == 0 {
                &[][..]
            } else {
                // SAFETY: CEF hands `data` with `data_length` bytes for the
                // duration of OnDownloadData; we copy nothing beyond it and
                // write before returning.
                unsafe { std::slice::from_raw_parts(data, data_length) }
            };
            let cancel = match self.accepted_state() {
                Some(mut state) => state.data(&evidence, data),
                None => false,
            };
            if cancel {
                let request = request.clone();
                request.cancel();
            }
        }

        fn auth_credentials(
            &self,
            _is_proxy: std::os::raw::c_int,
            _host: Option<&CefString>,
            _port: std::os::raw::c_int,
            _realm: Option<&CefString>,
            _scheme: Option<&CefString>,
            callback: Option<&mut AuthCallback>,
        ) -> std::os::raw::c_int {
            // Claim the challenge and deny it. Returning true prevents CEF
            // from falling through to the browser RequestHandler auth path;
            // cancelling the callback fails the request without credentials.
            if let Some(callback) = callback {
                callback.cancel();
            }
            1
        }
    }
}

impl DownloadClient {
    /// The one state this client may enter. A cloned/stale wrapper keeps its
    /// old Arc and cannot enter another request's state.
    fn accepted_state(&self) -> Option<std::sync::MutexGuard<'_, Inner>> {
        let state = self.state.lock().ok()?;
        if state.accepts(&self.callback) {
            Some(state)
        } else {
            None
        }
    }

    fn null_request(&self) {
        if let Some(mut state) = self.accepted_state() {
            state.note("null_request");
            state.fail(TransferFailure::Network);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT_SCRATCH: AtomicU64 = AtomicU64::new(1);

    struct Scratch {
        dir: PathBuf,
    }

    impl Scratch {
        fn new() -> Self {
            let name = format!(
                "tb-owned-download-{}-{}",
                std::process::id(),
                NEXT_SCRATCH.fetch_add(1, Ordering::Relaxed)
            );
            let dir = std::env::temp_dir().join(name);
            std::fs::create_dir(&dir).expect("create scratch dir");
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt as _;
                std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700))
                    .expect("private scratch dir");
            }
            Self { dir }
        }

        fn staging(&self) -> Staging {
            Staging::create(&self.dir, "download.partial").expect("create staging")
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    fn plan() -> RequestPlan {
        RequestPlan::for_exposed_link(
            "https://example.test/files/report.csv?download=1",
            "https://example.test/page",
        )
        .expect("same-origin link")
    }

    fn limits() -> Limits {
        Limits::new(4, 16, 40, Duration::from_secs(60)).expect("limits")
    }

    fn bounded_limits() -> Limits {
        Limits::bounded(16, 40, Duration::from_secs(60)).expect("bounded limits")
    }

    fn good(total: u64) -> ResponseEvidence {
        ResponseEvidence {
            status: 200,
            url: "https://example.test/files/report.csv?download=1".to_owned(),
            mime: "application/octet-stream".to_owned(),
            disposition: "attachment; filename=\"report.csv\"".to_owned(),
            content_length: Ok(Some(total)),
            cached: false,
        }
    }

    fn capability() -> Arc<CallbackCapability> {
        callback_capability()
    }

    fn active() -> Inner {
        let scratch = Scratch::new();
        Inner::new(
            "https://example.test/files/report.csv?download=1".to_owned(),
            "https://example.test:443".to_owned(),
            limits(),
            scratch.staging(),
            Instant::now(),
            capability(),
            false,
        )
    }

    #[test]
    fn the_pure_plan_uses_the_binding_flags_and_exact_origin() {
        let plan = plan();
        assert_eq!(plan.origin(), "https://example.test:443");
        assert_eq!(plan.flags(), required_flags());
        assert_eq!(plan.flags() & allow_stored_credentials_flag(), 0);
        assert_eq!(plan.flags() & no_download_data_flag(), 0);
        assert!(plan.is_transport_safe());
        assert_eq!(plan.method(), "GET");
        assert!(plan.headers_empty());
        assert!(plan.frame_associated());
    }

    #[test]
    fn start_requires_a_live_main_frame_with_the_exact_witness_and_origin() {
        let plan = plan();
        let witness = DocumentWitness::new(
            PageId::new(3),
            DocumentId::new(9),
            "frame-1",
            "https://example.test/page",
        )
        .expect("witness");
        let limits = limits();
        let good = FrameFacts {
            valid: true,
            main: true,
            identifier: "frame-1",
            url: "https://example.test/page",
        };
        assert!(validate_start(&plan, &witness, &limits, &good).is_ok());
        assert_eq!(
            validate_start(
                &plan,
                &witness,
                &limits,
                &FrameFacts {
                    identifier: "frame-2",
                    ..good
                }
            ),
            Err(StartRefusal::WrongFrame)
        );
        assert_eq!(
            validate_start(
                &plan,
                &witness,
                &limits,
                &FrameFacts {
                    main: false,
                    ..good
                }
            ),
            Err(StartRefusal::NotLiveMainFrame)
        );
        assert_eq!(
            validate_start(
                &plan,
                &witness,
                &limits,
                &FrameFacts {
                    url: "https://other.test/page",
                    ..good
                }
            ),
            Err(StartRefusal::WrongOrigin)
        );
    }

    #[test]
    fn cross_origin_and_unsafe_urls_are_refused() {
        for (link, document, refusal) in [
            (
                "https://other.test/a",
                "https://example.test/page",
                PlanRefusal::CrossOrigin,
            ),
            (
                "https://example.test/a#frag",
                "https://example.test/page",
                PlanRefusal::HasFragment,
            ),
            (
                "https://user:pw@example.test/a",
                "https://example.test/page",
                PlanRefusal::HasUserinfo,
            ),
            (
                "https://example.test:bad/a",
                "https://example.test/page",
                PlanRefusal::BadPort,
            ),
            ("", "https://example.test/page", PlanRefusal::Empty),
        ] {
            assert_eq!(
                RequestPlan::for_exposed_link(link, document),
                Err(refusal),
                "{link}"
            );
        }
    }

    #[test]
    fn limits_require_a_known_size_within_the_cap() {
        assert!(Limits::new(4, 4, 40, Duration::from_secs(1)).is_ok());
        assert_eq!(
            Limits::new(0, 4, 40, Duration::from_secs(1)),
            Err(StartRefusal::BadLimits)
        );
        assert_eq!(
            Limits::new(5, 4, 40, Duration::from_secs(1)),
            Err(StartRefusal::BadLimits)
        );
        assert_eq!(
            Limits::new(4, 4, 0, Duration::from_secs(1)),
            Err(StartRefusal::BadLimits)
        );
    }

    #[test]
    fn attachment_disposition_is_required_and_names_are_display_only() {
        assert_eq!(
            attachment_name("attachment; filename=\"../report.csv\"", 40).as_deref(),
            Some("report.csv")
        );
        assert_eq!(
            attachment_name("attachment", 40).as_deref(),
            Some("download")
        );
        assert_eq!(attachment_name("inline; filename=\"x\"", 40), None);
        assert!(active_mime("text/html; charset=utf-8"));
        assert!(!active_mime("application/octet-stream"));
    }

    #[test]
    fn staging_is_exclusive_owner_only_same_inode_and_removed_on_drop() {
        let scratch = Scratch::new();
        let path = scratch.dir.join("download.partial");
        let mut staging = scratch.staging();
        assert!(path.exists());
        staging.write_all(b"abc").expect("write");
        let artifact = staging.finish(3).expect("finish");
        assert_eq!(artifact.bytes(), 3);
        assert_eq!(artifact.path(), path.as_path());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            assert_eq!(
                std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        drop(artifact);
        assert!(!path.exists());
    }

    #[test]
    fn staging_wrong_size_fails_and_removes_only_its_file() {
        let scratch = Scratch::new();
        let path = scratch.dir.join("download.partial");
        let mut staging = scratch.staging();
        staging.write_all(b"abcd").expect("write");
        assert!(matches!(
            staging.finish(5),
            Err(TransferFailure::Interrupted)
        ));
        assert!(!path.exists());
    }

    #[test]
    fn a_complete_transfer_requires_exact_known_size_and_yields_one_artifact() {
        let scratch = Scratch::new();
        let mut inner = Inner::new(
            "https://example.test/files/report.csv?download=1".to_owned(),
            "https://example.test:443".to_owned(),
            limits(),
            scratch.staging(),
            Instant::now(),
            capability(),
            false,
        );
        let evidence = good(4);
        assert!(!inner.progress(&evidence, 0, 4));
        assert!(!inner.data(&evidence, b"ab"));
        assert!(!inner.data(&evidence, b"cd"));
        assert!(!inner.complete(&evidence, UrlrequestStatus::SUCCESS, Errorcode::NONE));
        let artifact = inner.take_completed().expect("completed");
        assert_eq!(artifact.bytes(), 4);
        assert_eq!(artifact.name(), "report.csv");
        assert!(inner.take_completed().is_none());
    }

    #[test]
    fn a_bounded_transfer_takes_the_first_response_length_and_keeps_it_exact() {
        let scratch = Scratch::new();
        let mut inner = Inner::new(
            "https://example.test/files/report.csv?download=1".to_owned(),
            "https://example.test:443".to_owned(),
            bounded_limits(),
            scratch.staging(),
            Instant::now(),
            capability(),
            false,
        );
        let evidence = good(4);
        assert!(!inner.progress(&evidence, 0, 4));
        assert!(!inner.data(&evidence, b"ab"));
        assert!(!inner.data(&evidence, b"cd"));
        assert!(!inner.complete(&evidence, UrlrequestStatus::SUCCESS, Errorcode::NONE));
        let artifact = inner.take_completed().expect("completed");
        assert_eq!(artifact.bytes(), 4);
        assert_eq!(artifact.name(), "report.csv");
    }

    // Signed fixture assertion: a 200 attachment with no usable
    // Content-Length must fail without a byte or artifact, never guess.
    #[test]
    fn signed_fixture_response_without_length_fails_and_removes_staging() {
        let scratch = Scratch::new();
        let path = scratch.dir.join("download.partial");
        let mut inner = Inner::new(
            "https://example.test/files/report.csv?download=1".to_owned(),
            "https://example.test:443".to_owned(),
            bounded_limits(),
            scratch.staging(),
            Instant::now(),
            capability(),
            true,
        );
        let unknown = ResponseEvidence {
            content_length: Ok(None),
            ..good(4)
        };
        assert!(inner.data(&unknown, b"ab"));
        assert_eq!(
            inner.status(),
            OwnedStatus::Failed(TransferFailure::Unsupported)
        );
        assert_eq!(inner.failure_gate(), Some("length_unknown"));
        assert!(!path.exists());
        assert!(inner.take_completed().is_none());
    }

    #[test]
    fn a_bounded_response_rejects_an_ambiguous_or_over_cap_length() {
        let scratch = Scratch::new();
        let mut inner = Inner::new(
            "https://example.test/files/report.csv?download=1".to_owned(),
            "https://example.test:443".to_owned(),
            bounded_limits(),
            scratch.staging(),
            Instant::now(),
            capability(),
            true,
        );
        assert!(inner.progress(&good(4), 0, 5));
        assert_eq!(inner.failure_gate(), Some("length_hint"));
        assert_eq!(
            inner.status(),
            OwnedStatus::Failed(TransferFailure::Interrupted)
        );

        let scratch = Scratch::new();
        let mut inner = Inner::new(
            "https://example.test/files/report.csv?download=1".to_owned(),
            "https://example.test:443".to_owned(),
            bounded_limits(),
            scratch.staging(),
            Instant::now(),
            capability(),
            true,
        );
        assert!(inner.progress(&good(17), 0, 17));
        assert_eq!(inner.failure_gate(), Some("length_cap"));
        assert_eq!(
            inner.status(),
            OwnedStatus::Failed(TransferFailure::TooLarge)
        );
    }

    // Signed fixture assertion: after a document/ownership loss during the
    // slow body, cancellation leaves no completed artifact and removes staging.
    #[test]
    fn signed_fixture_ownership_loss_cancels_without_an_artifact() {
        let scratch = Scratch::new();
        let path = scratch.dir.join("download.partial");
        let mut inner = Inner::new(
            "https://example.test/files/report.csv?download=1".to_owned(),
            "https://example.test:443".to_owned(),
            bounded_limits(),
            scratch.staging(),
            Instant::now(),
            capability(),
            false,
        );
        assert!(!inner.progress(&good(4), 0, 4));
        assert!(!inner.data(&good(4), b"ab"));
        assert!(inner.cancel(StopReason::Navigation));
        assert_eq!(
            inner.status(),
            OwnedStatus::Cancelled(StopReason::Navigation)
        );
        assert!(inner.take_completed().is_none());
        assert!(!path.exists());
    }

    #[test]
    fn short_body_redirect_cached_and_unknown_length_all_fail_cleanly() {
        let scratch = Scratch::new();
        let mut inner = Inner::new(
            "https://example.test/files/report.csv?download=1".to_owned(),
            "https://example.test:443".to_owned(),
            limits(),
            scratch.staging(),
            Instant::now(),
            capability(),
            false,
        );
        let evidence = good(4);
        assert!(!inner.data(&evidence, b"ab"));
        assert!(!inner.complete(&evidence, UrlrequestStatus::SUCCESS, Errorcode::NONE));
        assert_eq!(
            inner.status(),
            OwnedStatus::Failed(TransferFailure::Interrupted)
        );

        let mut inner = active();
        let redirect = ResponseEvidence {
            status: 302,
            ..good(4)
        };
        assert!(inner.progress(&redirect, 0, 4));
        assert_eq!(
            inner.status(),
            OwnedStatus::Failed(TransferFailure::Unsupported)
        );

        let mut inner = active();
        let unknown = ResponseEvidence {
            content_length: Ok(None),
            ..good(4)
        };
        assert!(inner.progress(&unknown, 0, -1));
        assert_eq!(
            inner.status(),
            OwnedStatus::Failed(TransferFailure::Unsupported)
        );

        let mut inner = active();
        let cached = ResponseEvidence {
            cached: true,
            ..good(4)
        };
        assert!(inner.data(&cached, b"abcd"));
        assert_eq!(
            inner.status(),
            OwnedStatus::Failed(TransferFailure::Unsupported)
        );
    }

    #[test]
    fn over_cap_data_stops_the_request() {
        let mut inner = active();
        let evidence = good(4);
        assert!(!inner.progress(&evidence, 0, 4));
        assert!(inner.data(&evidence, b"12345"));
        assert_eq!(
            inner.status(),
            OwnedStatus::Failed(TransferFailure::TooLarge)
        );
    }

    #[test]
    fn a_stale_or_cancelled_client_capability_cannot_enter_a_new_request() {
        let scratch = Scratch::new();
        let stale = callback_capability();
        let mut old = Inner::new(
            "https://example.test/files/report.csv?download=1".to_owned(),
            "https://example.test:443".to_owned(),
            limits(),
            scratch.staging(),
            Instant::now(),
            stale.clone(),
            false,
        );
        assert!(old.cancel(StopReason::Expired));
        assert_eq!(old.status(), OwnedStatus::Cancelled(StopReason::Expired));

        let scratch = Scratch::new();
        let current = callback_capability();
        let fresh = Inner::new(
            "https://example.test/files/other.csv?download=1".to_owned(),
            "https://example.test:443".to_owned(),
            limits(),
            scratch.staging(),
            Instant::now(),
            current.clone(),
            false,
        );
        assert!(!fresh.accepts(&stale));
        assert_eq!(fresh.status(), OwnedStatus::Awaiting);
        assert!(fresh.accepts(&current));
    }

    #[test]
    fn observed_interruption_names_one_finite_gate_and_never_a_value() {
        let scratch = Scratch::new();
        let mut inner = Inner::new(
            "https://example.test/files/report.csv?download=1".to_owned(),
            "https://example.test:443".to_owned(),
            limits(),
            scratch.staging(),
            Instant::now(),
            capability(),
            true,
        );
        assert!(inner.progress(&good(4), 0, 5));
        assert_eq!(
            inner.status(),
            OwnedStatus::Failed(TransferFailure::Interrupted)
        );
        assert_eq!(inner.failure_gate(), Some("length_hint"));

        let scratch = Scratch::new();
        let mut inner = Inner::new(
            "https://example.test/files/report.csv?download=1".to_owned(),
            "https://example.test:443".to_owned(),
            limits(),
            scratch.staging(),
            Instant::now(),
            capability(),
            false,
        );
        assert!(inner.progress(&good(4), 0, 5));
        assert!(inner.failure_gate().is_none());
    }

    #[test]
    fn early_complete_before_start_returns_is_not_lost() {
        let scratch = Scratch::new();
        let mut inner = Inner::new(
            "https://example.test/files/report.csv?download=1".to_owned(),
            "https://example.test:443".to_owned(),
            limits(),
            scratch.staging(),
            Instant::now(),
            capability(),
            false,
        );
        let evidence = good(4);
        assert!(!inner.data(&evidence, b"abcd"));
        assert!(!inner.complete(&evidence, UrlrequestStatus::SUCCESS, Errorcode::NONE));
        assert_eq!(inner.status(), OwnedStatus::Completed);
        assert!(inner.take_completed().is_some());
    }

    #[test]
    fn terminal_duplicates_and_callbacks_after_cancel_are_ignored() {
        let scratch = Scratch::new();
        let mut inner = Inner::new(
            "https://example.test/files/report.csv?download=1".to_owned(),
            "https://example.test:443".to_owned(),
            limits(),
            scratch.staging(),
            Instant::now(),
            capability(),
            false,
        );
        let evidence = good(4);
        assert!(!inner.data(&evidence, b"abcd"));
        assert!(!inner.complete(&evidence, UrlrequestStatus::SUCCESS, Errorcode::NONE));
        assert!(!inner.complete(&evidence, UrlrequestStatus::SUCCESS, Errorcode::NONE));
        assert_eq!(inner.status(), OwnedStatus::Completed);
        assert!(inner.take_completed().is_some());
        assert!(inner.take_completed().is_none());

        let mut inner = active();
        assert!(inner.cancel(StopReason::PageClosed));
        assert!(!inner.data(&evidence, b"abcd"));
        assert!(!inner.complete(&evidence, UrlrequestStatus::SUCCESS, Errorcode::NONE));
        assert_eq!(
            inner.status(),
            OwnedStatus::Cancelled(StopReason::PageClosed)
        );
        assert!(inner.take_completed().is_none());
    }

    #[test]
    fn expiry_cancels_and_removes_the_staging_file() {
        let scratch = Scratch::new();
        let path = scratch.dir.join("download.partial");
        let mut inner = Inner::new(
            "https://example.test/files/report.csv?download=1".to_owned(),
            "https://example.test:443".to_owned(),
            limits(),
            scratch.staging(),
            Instant::now(),
            capability(),
            false,
        );
        assert!(inner.expire(Instant::now() + Duration::from_secs(61)));
        assert_eq!(inner.status(), OwnedStatus::Cancelled(StopReason::Expired));
        assert!(!path.exists());
    }
}

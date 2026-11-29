// Bounded diagnostics for one panel page: console and exception metadata,
// network metadata and the action timeline, each allowlisted before it is
// stored. The state belongs to the caller's `PanelPage`; there is no thread
// local and no global registry. A feed names both the page and the document
// generation it came from, so a late callback cannot land in another page or
// the document that replaced it.
//
// What is deliberately absent: console text, exception messages, request and
// response headers, bodies, cookies, form values, arbitrary URLs, and raw CDP
// or Eval. A console line can contain anything the page typed into a field; a
// URL can carry a bearer token in its query or fragment. This module therefore
// keeps only safe metadata (level, kind, origin, line, byte count) and turns
// URLs into origins by dropping userinfo, path, query and fragment. The parent
// may add an explicitly gated content policy later; that behaviour is not
// implemented here or claimed as implemented.
//
// Parent plumbing (not in this file):
//
// - `DisplayHandler::on_console_message` (panel.rs): turn `level` into its
//   `get_raw()` value, keep `message.len()` only, parse `source` through
//   `Origin`, and call `record_console` with the current `DocumentId`.
// - The same page's `DevToolsMessageObserver::on_dev_tools_event` sees
//   `Network.responseReceived` and `Network.loadingFailed`. Feed them as
//   `NetworkObservation`; `Network.responseReceived`'s `response.url()` is the
//   source for the origin while `request.method()`, `response.status()`,
//   `response.mimeType()` and the event `type` supply the rest.
//   `Network.loadingFailed` has no response, so its request URL supplies the
//   origin and `errorText` is classified, never stored.
// - `Network.requestWillBeSent` is parent-side correlation only: keep its
//   requestId, URL, method and a monotonic start time for the matching
//   response or failure, then pass `duration_ms`. This module has no method
//   that forwards a CDP command, so enabling Network and Runtime for these
//   events does not expose `Network.*` or `Runtime.evaluate` to a caller.
// - `Runtime.exceptionThrown` becomes `ConsoleObservation` with kind
//   `Exception`, `exceptionDetails.url`, its `lineNumber`/`columnNumber`, and
//   the exception text's byte count. It is not console text.
// - `LoadHandler::on_load_start` for the main frame is where the parent calls
//   `begin_document(next_generation)`. CEF calls it after a committed
//   cross-document navigation, not for fragment/history changes or a
//   navigation that failed before commit, so a same-page route or a cancelled
//   load keeps the document's entries. A newer generation clears all three
//   buffers; the same generation is idempotent, so a duplicate callback does
//   not erase the document being read. An older generation is refused.
// - `PanelPage::drop` calls `close()` before taking the DevTools observer
//   away. Closing clears the buffers and refuses later events. The observer
//   registration itself is what disconnects the event feed: `PanelPage` drops
//   its `Registration` (panel.rs, `observer = None`), CEF stops calling the
//   observer, and no worker or thread outlives the page.
//
// Adapted (not copied verbatim) from these MIT sources:
//
// T3 Code, commit 46c0db9b2753a4b3501c039be16ff0bac8d86000,
// apps/server/src/preview/ServerBrowser.ts (`pushBounded`,
// `DIAGNOSTIC_BUFFER_LIMIT`, `ACTION_TIMELINE_LIMIT`, console/network pushes),
// apps/server/src/preview/ServerBrowserPage.ts (`withoutDataPayload` and the
// media-type-only treatment of `data:` URLs), and
// packages/contracts/src/previewAutomation.ts (console, network and action
// entry shapes). Copyright (c) 2026 T3 Tools Inc.
//
// Orca, commit 1d0435cbba5ac4665fe71b2db2e3486fb2920005,
// src/main/browser/agent-browser/observation/agent-browser-action-effects.ts
// (`runWithActionEffects`, redact before clip, bounded effect lists),
// src/main/browser/agent-browser/observation/agent-browser-log-entries.ts
// (`keepLast`/bounded console and network results), and
// src/shared/browser/navigation/browser-url.ts (`redactKagiSessionToken`,
// whose lesson is redact before shortening). Copyright (c) 2026 Lovecast Inc.
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

use std::collections::VecDeque;
use std::fmt;

/// T3's `DIAGNOSTIC_BUFFER_LIMIT`: enough recent console or network entries
/// to explain a failed action without letting a chatty page grow the page.
pub const DEFAULT_EVENT_LIMIT: usize = 200;
/// T3's `ACTION_TIMELINE_LIMIT`.
pub const DEFAULT_ACTION_LIMIT: usize = 50;
/// A longer origin is dropped rather than cut: a shortened host could name a
/// different site, and the caller cannot tell that it happened.
pub const MAX_ORIGIN_CHARS: usize = 255;

/// Which panel page this state belongs to. The caller makes the value unique
/// for the page's lifetime; this module never invents one, so two pages on one
/// thread cannot share a state by accident.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct PageId(u64);

impl PageId {
    pub const fn new(raw: u64) -> Self {
        Self(raw)
    }

    pub const fn get(self) -> u64 {
        self.0
    }
}

/// One document in one page: the pair every feed is checked against. It is
/// only made by [`PageDiagnostics::begin_document`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct DocumentId {
    page: PageId,
    generation: u64,
}

impl DocumentId {
    pub const fn page(self) -> PageId {
        self.page
    }

    pub const fn generation(self) -> u64 {
        self.generation
    }
}

/// Buffer sizes for one page. Zero is allowed and keeps nothing, while still
/// counting what was dropped.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Limits {
    pub console: usize,
    pub network: usize,
    pub actions: usize,
}

impl Limits {
    pub const fn new(console: usize, network: usize, actions: usize) -> Self {
        Self {
            console,
            network,
            actions,
        }
    }
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            console: DEFAULT_EVENT_LIMIT,
            network: DEFAULT_EVENT_LIMIT,
            actions: DEFAULT_ACTION_LIMIT,
        }
    }
}

/// Newest entries win; the oldest is evicted and counted. A caller can say
/// exactly how much was omitted instead of silently presenting a full history.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BoundedBuffer<T> {
    items: VecDeque<T>,
    limit: usize,
    dropped: u64,
}

impl<T> BoundedBuffer<T> {
    pub fn new(limit: usize) -> Self {
        Self {
            items: VecDeque::new(),
            limit,
            dropped: 0,
        }
    }

    pub fn limit(&self) -> usize {
        self.limit
    }

    pub fn len(&self) -> usize {
        self.items.len()
    }

    pub fn is_empty(&self) -> bool {
        self.items.is_empty()
    }

    /// How many entries this buffer has dropped since it was last cleared.
    pub fn dropped(&self) -> u64 {
        self.dropped
    }

    pub fn truncated(&self) -> bool {
        self.dropped > 0
    }

    /// Adds one entry and returns the one it evicted, if any. With a zero
    /// limit the new entry is returned and only the drop count moves.
    pub fn push(&mut self, item: T) -> Option<T> {
        if self.limit == 0 {
            self.dropped = self.dropped.saturating_add(1);
            return Some(item);
        }
        let evicted = if self.items.len() == self.limit {
            self.items.pop_front()
        } else {
            None
        };
        if evicted.is_some() {
            self.dropped = self.dropped.saturating_add(1);
        }
        self.items.push_back(item);
        evicted
    }

    pub fn iter(&self) -> std::collections::vec_deque::Iter<'_, T> {
        self.items.iter()
    }

    pub fn iter_mut(&mut self) -> std::collections::vec_deque::IterMut<'_, T> {
        self.items.iter_mut()
    }

    pub fn clear(&mut self) {
        self.items.clear();
        self.dropped = 0;
    }
}

impl<T: Clone> BoundedBuffer<T> {
    pub fn to_vec(&self) -> Vec<T> {
        self.items.iter().cloned().collect()
    }
}

/// A web origin with everything that can carry a secret removed: userinfo,
/// path, query and fragment are gone, the host is lowercased, and a default
/// port is dropped. Opaque schemes (`data:`, `blob:`, `file:`, `about:` and
/// the like) keep the scheme only, never the payload.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Origin(String);

impl Origin {
    /// Parses only enough of `raw` to produce a safe origin. A non-web URL
    /// becomes `scheme:`; a relative or malformed one becomes `None`. This is
    /// intentionally not a general URL parser: the path, query and fragment
    /// are never inspected beyond finding where the authority ends.
    pub fn parse(raw: &str) -> Option<Self> {
        let raw = raw.trim_start_matches(|c: char| c.is_ascii_control() || c.is_ascii_whitespace());
        if raw.is_empty() {
            return None;
        }
        let colon = raw.find(':')?;
        if colon == 0 || colon > 32 {
            return None;
        }
        let scheme_text = &raw[..colon];
        let mut scheme_bytes = scheme_text.bytes();
        if !scheme_bytes.next()?.is_ascii_alphabetic() {
            return None;
        }
        if !scheme_bytes.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.')) {
            return None;
        }
        let scheme = scheme_text.to_ascii_lowercase();
        let rest = &raw[colon + 1..];
        if !matches!(scheme.as_str(), "http" | "https" | "ws" | "wss") {
            return bounded_origin(format!("{scheme}:"));
        }

        let authority = rest
            .strip_prefix("//")?
            .split(['/', '?', '#', '\\'])
            .next()?;
        if authority.is_empty()
            || authority
                .chars()
                .any(|c| c.is_ascii_control() || c.is_ascii_whitespace())
        {
            return None;
        }
        // The last '@' separates userinfo from the host, as a browser reads it.
        let authority = authority
            .rsplit_once('@')
            .map_or(authority, |(_, host)| host);

        let (host, port) = if let Some(after_open) = authority.strip_prefix('[') {
            let end = after_open.find(']')?;
            let inside = &after_open[..end];
            if inside.is_empty()
                || !inside
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit() || b == b':' || b == b'.')
            {
                return None;
            }
            let after = &after_open[end + 1..];
            let port = if after.is_empty() {
                None
            } else {
                Some(parse_port(after.strip_prefix(':')?)?)
            };
            (format!("[{}]", inside.to_ascii_lowercase()), port)
        } else {
            let (host, port) = match authority.rsplit_once(':') {
                Some((host, port)) if !host.contains(':') && !port.is_empty() => {
                    (host, Some(parse_port(port)?))
                }
                _ => (authority, None),
            };
            if host.is_empty()
                || !host
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
            {
                return None;
            }
            (host.trim_end_matches('.').to_ascii_lowercase(), port)
        };
        if host.is_empty() {
            return None;
        }
        let default_port = matches!(
            (scheme.as_str(), port),
            ("http" | "ws", Some(80)) | ("https" | "wss", Some(443))
        );
        let origin = match port {
            Some(port) if !default_port => format!("{scheme}://{host}:{port}"),
            _ => format!("{scheme}://{host}"),
        };
        bounded_origin(origin)
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for Origin {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.0)
    }
}

fn parse_port(text: &str) -> Option<u16> {
    if text.is_empty() || text.len() > 5 || !text.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let port = text.parse::<u16>().ok()?;
    (port != 0).then_some(port)
}

fn bounded_origin(origin: String) -> Option<Origin> {
    (origin.len() <= MAX_ORIGIN_CHARS).then_some(Origin(origin))
}

/// CEF's `LogSeverity` values, limited to the names a panel may show.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ConsoleLevel {
    Verbose,
    Info,
    Warning,
    Error,
    Fatal,
    Unknown,
}

impl ConsoleLevel {
    /// `LogSeverity::get_raw()`: CEF's default is INFO (0), 1 is verbose,
    /// 2 info, 3 warning, 4 error, 5 fatal; 99 (disable) and anything newer
    /// are unknown.
    pub const fn from_cef(raw: u32) -> Self {
        match raw {
            1 => Self::Verbose,
            0 | 2 => Self::Info,
            3 => Self::Warning,
            4 => Self::Error,
            5 => Self::Fatal,
            _ => Self::Unknown,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Verbose => "verbose",
            Self::Info => "info",
            Self::Warning => "warning",
            Self::Error => "error",
            Self::Fatal => "fatal",
            Self::Unknown => "unknown",
        }
    }
}

/// CEF's `on_console_message` and DevTools' `Runtime.exceptionThrown` share
/// this metadata shape; the message itself is never kept.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ConsoleKind {
    Message,
    Exception,
}

impl ConsoleKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Message => "message",
            Self::Exception => "exception",
        }
    }
}

/// What the parent may hand to [`PageDiagnostics::record_console`]. `source`
/// is a caller-owned raw URL and `message_bytes` is a length, not content.
/// This type deliberately has no `Debug`, so a caller cannot casually log the
/// raw source while assembling it.
pub struct ConsoleObservation<'a> {
    /// `LogSeverity::get_raw()`.
    pub level: u32,
    pub kind: ConsoleKind,
    /// The URL CEF or CDP named for the message; only its origin survives.
    pub source: Option<&'a str>,
    pub line: u32,
    pub column: u32,
    /// `message.len()`; the text itself is not passed to this state.
    pub message_bytes: usize,
    pub at_ms: u64,
}

/// A stored console or exception entry: no text, no source path, no query.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ConsoleEvent {
    level: ConsoleLevel,
    kind: ConsoleKind,
    source: Option<Origin>,
    line: u32,
    column: u32,
    message_bytes: usize,
    at_ms: u64,
}

impl ConsoleEvent {
    pub const fn level(&self) -> ConsoleLevel {
        self.level
    }

    pub const fn kind(&self) -> ConsoleKind {
        self.kind
    }

    pub fn source(&self) -> Option<&Origin> {
        self.source.as_ref()
    }

    pub const fn line(&self) -> u32 {
        self.line
    }

    pub const fn column(&self) -> u32 {
        self.column
    }

    pub const fn message_bytes(&self) -> usize {
        self.message_bytes
    }

    pub const fn at_ms(&self) -> u64 {
        self.at_ms
    }
}

/// An HTTP method from the allowlist; an unfamiliar spelling becomes `Other`
/// and its bytes are not kept.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HttpMethod {
    Get,
    Head,
    Post,
    Put,
    Delete,
    Connect,
    Options,
    Trace,
    Patch,
    Other,
}

impl HttpMethod {
    pub fn parse(raw: &str) -> Self {
        match raw.trim().to_ascii_uppercase().as_str() {
            "GET" => Self::Get,
            "HEAD" => Self::Head,
            "POST" => Self::Post,
            "PUT" => Self::Put,
            "DELETE" => Self::Delete,
            "CONNECT" => Self::Connect,
            "OPTIONS" => Self::Options,
            "TRACE" => Self::Trace,
            "PATCH" => Self::Patch,
            _ => Self::Other,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Get => "GET",
            Self::Head => "HEAD",
            Self::Post => "POST",
            Self::Put => "PUT",
            Self::Delete => "DELETE",
            Self::Connect => "CONNECT",
            Self::Options => "OPTIONS",
            Self::Trace => "TRACE",
            Self::Patch => "PATCH",
            Self::Other => "OTHER",
        }
    }
}

/// CDP's `Network.responseReceived` resource type, reduced to an allowlist.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ResourceKind {
    Document,
    Stylesheet,
    Image,
    Media,
    Font,
    Script,
    TextTrack,
    Xhr,
    Fetch,
    WebSocket,
    Manifest,
    SignedExchange,
    Ping,
    Prefetch,
    Other,
}

impl ResourceKind {
    pub fn from_cdp(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "document" => Self::Document,
            "stylesheet" => Self::Stylesheet,
            "image" => Self::Image,
            "media" => Self::Media,
            "font" => Self::Font,
            "script" => Self::Script,
            "texttrack" => Self::TextTrack,
            "xhr" => Self::Xhr,
            "fetch" => Self::Fetch,
            "websocket" => Self::WebSocket,
            "manifest" => Self::Manifest,
            "signedexchange" => Self::SignedExchange,
            "ping" => Self::Ping,
            "prefetch" => Self::Prefetch,
            _ => Self::Other,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Document => "document",
            Self::Stylesheet => "stylesheet",
            Self::Image => "image",
            Self::Media => "media",
            Self::Font => "font",
            Self::Script => "script",
            Self::TextTrack => "texttrack",
            Self::Xhr => "xhr",
            Self::Fetch => "fetch",
            Self::WebSocket => "websocket",
            Self::Manifest => "manifest",
            Self::SignedExchange => "signedexchange",
            Self::Ping => "ping",
            Self::Prefetch => "prefetch",
            Self::Other => "other",
        }
    }
}

/// The essence of a response's content type, without parameters, charset or
/// any page-chosen value.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MimeClass {
    Html,
    Css,
    JavaScript,
    Json,
    Xml,
    Image,
    Font,
    Media,
    Text,
    Wasm,
    Other,
}

impl MimeClass {
    pub fn from_header(raw: &str) -> Self {
        let essence = raw
            .split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        match essence.as_str() {
            "text/html" | "application/xhtml+xml" => Self::Html,
            "text/css" => Self::Css,
            "text/javascript"
            | "application/javascript"
            | "application/ecmascript"
            | "application/x-javascript" => Self::JavaScript,
            "application/json" => Self::Json,
            "application/xml" | "text/xml" => Self::Xml,
            "application/wasm" => Self::Wasm,
            _ if essence.starts_with("image/") => Self::Image,
            _ if essence.starts_with("font/") || essence.starts_with("application/font") => {
                Self::Font
            }
            _ if essence.starts_with("audio/") || essence.starts_with("video/") => Self::Media,
            _ if essence.starts_with("text/") => Self::Text,
            _ if essence.ends_with("+json") => Self::Json,
            _ if essence.ends_with("+xml") => Self::Xml,
            _ => Self::Other,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Html => "html",
            Self::Css => "css",
            Self::JavaScript => "javascript",
            Self::Json => "json",
            Self::Xml => "xml",
            Self::Image => "image",
            Self::Font => "font",
            Self::Media => "media",
            Self::Text => "text",
            Self::Wasm => "wasm",
            Self::Other => "other",
        }
    }
}

/// Why a request failed, from Chromium's `net::ERR_*` text. The raw text is
/// never stored because it can quote the failed URL whole.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NetworkFailure {
    Aborted,
    NameNotResolved,
    ConnectionRefused,
    ConnectionReset,
    ConnectionClosed,
    TimedOut,
    Certificate,
    Blocked,
    InternetDisconnected,
    CacheMiss,
    Other,
}

impl NetworkFailure {
    pub fn classify(error_text: &str) -> Self {
        let text = error_text.to_ascii_uppercase();
        if text.contains("ERR_ABORTED") {
            Self::Aborted
        } else if text.contains("ERR_NAME_NOT_RESOLVED") {
            Self::NameNotResolved
        } else if text.contains("ERR_CONNECTION_REFUSED") {
            Self::ConnectionRefused
        } else if text.contains("ERR_CONNECTION_RESET") {
            Self::ConnectionReset
        } else if text.contains("ERR_CONNECTION_CLOSED") {
            Self::ConnectionClosed
        } else if text.contains("ERR_TIMED_OUT") || text.contains("ERR_CONNECTION_TIMED_OUT") {
            Self::TimedOut
        } else if text.contains("ERR_CERT") || text.contains("ERR_SSL") {
            Self::Certificate
        } else if text.contains("ERR_BLOCKED")
            || text.contains("ERR_UNSAFE")
            || text.contains("CORS")
        {
            Self::Blocked
        } else if text.contains("ERR_INTERNET_DISCONNECTED") {
            Self::InternetDisconnected
        } else if text.contains("ERR_CACHE") {
            Self::CacheMiss
        } else {
            Self::Other
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Aborted => "aborted",
            Self::NameNotResolved => "name_not_resolved",
            Self::ConnectionRefused => "connection_refused",
            Self::ConnectionReset => "connection_reset",
            Self::ConnectionClosed => "connection_closed",
            Self::TimedOut => "timed_out",
            Self::Certificate => "certificate",
            Self::Blocked => "blocked",
            Self::InternetDisconnected => "internet_disconnected",
            Self::CacheMiss => "cache_miss",
            Self::Other => "other",
        }
    }
}

/// What the parent may hand to [`PageDiagnostics::record_network`]. `url`,
/// `method`, `error`, `resource_type` and `mime` are raw browser values used
/// only to compute the allowlisted event; none is retained. This type has no
/// `Debug` for the same reason as `ConsoleObservation`.
pub struct NetworkObservation<'a> {
    /// `Network.responseReceived.response.url`, or the request URL for a
    /// `Network.loadingFailed`.
    pub url: &'a str,
    pub method: &'a str,
    /// `response.status`, or `None` for a failed request with no response.
    pub status: Option<u16>,
    pub failed: bool,
    /// `Network.loadingFailed.errorText`; classified, never stored.
    pub error: Option<&'a str>,
    /// CDP's `Network.responseReceived.type`.
    pub resource_type: Option<&'a str>,
    /// `response.mimeType`; only its essence is kept.
    pub mime: Option<&'a str>,
    pub at_ms: u64,
    pub duration_ms: Option<u64>,
}

/// One safe network entry: origin, method, status, failure class, resource
/// class, MIME class and timing. No headers, body, cookie, query or path.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NetworkEvent {
    origin: Option<Origin>,
    method: HttpMethod,
    status: Option<u16>,
    failed: bool,
    failure: Option<NetworkFailure>,
    resource: ResourceKind,
    mime: Option<MimeClass>,
    at_ms: u64,
    duration_ms: Option<u32>,
}

impl NetworkEvent {
    fn from_observation(observation: &NetworkObservation<'_>) -> Self {
        let status = observation
            .status
            .filter(|status| (100..=599).contains(status));
        Self {
            origin: Origin::parse(observation.url),
            method: HttpMethod::parse(observation.method),
            status,
            failed: observation.failed,
            failure: observation
                .failed
                .then(|| NetworkFailure::classify(observation.error.unwrap_or_default())),
            resource: observation
                .resource_type
                .map_or(ResourceKind::Other, ResourceKind::from_cdp),
            mime: observation.mime.map(MimeClass::from_header),
            at_ms: observation.at_ms,
            duration_ms: observation
                .duration_ms
                .map(|duration| duration.min(u64::from(u32::MAX)) as u32),
        }
    }

    pub fn origin(&self) -> Option<&Origin> {
        self.origin.as_ref()
    }

    pub const fn method(&self) -> HttpMethod {
        self.method
    }

    pub const fn status(&self) -> Option<u16> {
        self.status
    }

    pub const fn failed(&self) -> bool {
        self.failed
    }

    pub const fn failure(&self) -> Option<NetworkFailure> {
        self.failure
    }

    pub const fn resource(&self) -> ResourceKind {
        self.resource
    }

    pub const fn mime(&self) -> Option<MimeClass> {
        self.mime
    }

    pub const fn at_ms(&self) -> u64 {
        self.at_ms
    }

    pub const fn duration_ms(&self) -> Option<u32> {
        self.duration_ms
    }
}

/// What an action was, from T3's operation names. The raw action string is not
/// kept; an unfamiliar one becomes `Other`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ActionKind {
    Open,
    Close,
    Click,
    Hover,
    Drag,
    Type,
    Press,
    Scroll,
    Select,
    Navigate,
    Back,
    Forward,
    Reload,
    Stop,
    Snapshot,
    Screenshot,
    Wait,
    Evaluate,
    Dialog,
    Upload,
    Resize,
    Recording,
    Other,
}

impl ActionKind {
    pub fn from_name(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "open" => Self::Open,
            "close" => Self::Close,
            "click" => Self::Click,
            "hover" => Self::Hover,
            "drag" => Self::Drag,
            "type" => Self::Type,
            "press" => Self::Press,
            "scroll" => Self::Scroll,
            "select" => Self::Select,
            "navigate" | "goto" => Self::Navigate,
            "goback" | "back" => Self::Back,
            "goforward" | "forward" => Self::Forward,
            "reload" => Self::Reload,
            "stop" => Self::Stop,
            "snapshot" => Self::Snapshot,
            "screenshot" => Self::Screenshot,
            "waitfor" | "wait" => Self::Wait,
            "evaluate" => Self::Evaluate,
            "dialog" => Self::Dialog,
            "upload" => Self::Upload,
            "resize" => Self::Resize,
            "recordingstart" | "recordingstop" | "recording" => Self::Recording,
            _ => Self::Other,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::Close => "close",
            Self::Click => "click",
            Self::Hover => "hover",
            Self::Drag => "drag",
            Self::Type => "type",
            Self::Press => "press",
            Self::Scroll => "scroll",
            Self::Select => "select",
            Self::Navigate => "navigate",
            Self::Back => "back",
            Self::Forward => "forward",
            Self::Reload => "reload",
            Self::Stop => "stop",
            Self::Snapshot => "snapshot",
            Self::Screenshot => "screenshot",
            Self::Wait => "wait",
            Self::Evaluate => "evaluate",
            Self::Dialog => "dialog",
            Self::Upload => "upload",
            Self::Resize => "resize",
            Self::Recording => "recording",
            Self::Other => "other",
        }
    }
}

/// The action's state in the timeline, matching T3's four statuses.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ActionStatus {
    Running,
    Succeeded,
    Failed,
    Interrupted,
}

impl ActionStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Succeeded => "succeeded",
            Self::Failed => "failed",
            Self::Interrupted => "interrupted",
        }
    }
}

/// A terminal result for [`PageDiagnostics::finish_action`]. `Running` is not
/// accepted here because only `start_action` creates that state.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ActionOutcome {
    Succeeded,
    Failed,
    Interrupted,
}

impl ActionOutcome {
    const fn status(self) -> ActionStatus {
        match self {
            Self::Succeeded => ActionStatus::Succeeded,
            Self::Failed => ActionStatus::Failed,
            Self::Interrupted => ActionStatus::Interrupted,
        }
    }

    pub const fn as_str(self) -> &'static str {
        self.status().as_str()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct ActionId(u64);

impl ActionId {
    pub const fn get(self) -> u64 {
        self.0
    }
}

/// The safe summary of what an action changed, following Orca's
/// `BrowserActionEffects` but reduced to origins and counts. Titles, page text,
/// console messages, filenames and tab URLs are deliberately absent.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ActionEffects {
    /// Set only when the action changed the origin. The origin is already
    /// stripped, so a token in a query or fragment cannot appear here.
    pub navigated_to: Option<Origin>,
    pub loading: bool,
    pub load_failed: bool,
    /// How many tabs the action opened, without their URLs.
    pub opened_tabs: u8,
    pub popups: u8,
    pub downloads: u8,
    pub blocked_print: bool,
    /// False when the page was still changing at the parent's settle cap.
    pub settled: bool,
}

/// One entry in the action timeline.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ActionEvent {
    id: ActionId,
    kind: ActionKind,
    status: ActionStatus,
    started_at_ms: u64,
    completed_at_ms: Option<u64>,
    effects: Option<ActionEffects>,
}

impl ActionEvent {
    pub const fn id(&self) -> ActionId {
        self.id
    }

    pub const fn kind(&self) -> ActionKind {
        self.kind
    }

    pub const fn status(&self) -> ActionStatus {
        self.status
    }

    pub const fn started_at_ms(&self) -> u64 {
        self.started_at_ms
    }

    pub const fn completed_at_ms(&self) -> Option<u64> {
        self.completed_at_ms
    }

    pub fn effects(&self) -> Option<&ActionEffects> {
        self.effects.as_ref()
    }
}

/// Why a feed was refused. Refusal never mutates a buffer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FeedError {
    /// [`PageDiagnostics::close`] has run; the page is gone.
    Closed,
    /// No `begin_document` has named the current document yet.
    NoDocument,
    /// The event belongs to another page or an earlier generation.
    StaleDocument,
}

impl FeedError {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Closed => "closed",
            Self::NoDocument => "no_document",
            Self::StaleDocument => "stale_document",
        }
    }
}

/// Why a document could not be started.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DocumentChangeError {
    /// The page is closed.
    Closed,
    /// The offered generation is older than the one already being read.
    StaleGeneration,
}

impl DocumentChangeError {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Closed => "closed",
            Self::StaleGeneration => "stale_generation",
        }
    }
}

/// What happened to a finish request.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FinishOutcome {
    Updated,
    /// The action had already reached a terminal status; its first result wins.
    AlreadyFinished,
    /// The bounded timeline had already evicted this action.
    Evicted,
    /// No action with this id was ever started.
    Unknown,
    Rejected(FeedError),
}

/// One page's diagnostics. Construct it with the page's id, feed it only with
/// a `DocumentId` this state made, and close it with the page.
#[derive(Debug)]
pub struct PageDiagnostics {
    page: PageId,
    limits: Limits,
    document: Option<DocumentId>,
    console: BoundedBuffer<ConsoleEvent>,
    network: BoundedBuffer<NetworkEvent>,
    actions: BoundedBuffer<ActionEvent>,
    next_action: u64,
    closed: bool,
}

impl PageDiagnostics {
    pub fn new(page: PageId, limits: Limits) -> Self {
        Self {
            page,
            limits,
            document: None,
            console: BoundedBuffer::new(limits.console),
            network: BoundedBuffer::new(limits.network),
            actions: BoundedBuffer::new(limits.actions),
            next_action: 0,
            closed: false,
        }
    }

    pub const fn page(&self) -> PageId {
        self.page
    }

    pub const fn limits(&self) -> Limits {
        self.limits
    }

    pub const fn document(&self) -> Option<DocumentId> {
        self.document
    }

    pub const fn is_closed(&self) -> bool {
        self.closed
    }

    /// Starts reading `generation` for this page. A newer generation clears
    /// every buffer; the same generation is a no-op so a duplicate load-start
    /// callback cannot erase live entries. An older generation is refused.
    pub fn begin_document(&mut self, generation: u64) -> Result<DocumentId, DocumentChangeError> {
        if self.closed {
            return Err(DocumentChangeError::Closed);
        }
        if let Some(current) = self.document {
            if generation == current.generation {
                return Ok(current);
            }
            if generation < current.generation {
                return Err(DocumentChangeError::StaleGeneration);
            }
        }
        self.clear_events();
        let document = DocumentId {
            page: self.page,
            generation,
        };
        self.document = Some(document);
        Ok(document)
    }

    /// Records console or exception metadata for `document`. `Ok(true)` means
    /// the bounded buffer evicted an older entry.
    pub fn record_console(
        &mut self,
        document: DocumentId,
        observation: ConsoleObservation<'_>,
    ) -> Result<bool, FeedError> {
        self.accept(document)?;
        let event = ConsoleEvent {
            level: ConsoleLevel::from_cef(observation.level),
            kind: observation.kind,
            source: observation.source.and_then(Origin::parse),
            line: observation.line,
            column: observation.column,
            message_bytes: observation.message_bytes,
            at_ms: observation.at_ms,
        };
        Ok(self.console.push(event).is_some())
    }

    /// Records one network metadata entry for `document`. `Ok(true)` means the
    /// bounded buffer evicted an older entry.
    pub fn record_network(
        &mut self,
        document: DocumentId,
        observation: NetworkObservation<'_>,
    ) -> Result<bool, FeedError> {
        self.accept(document)?;
        Ok(self
            .network
            .push(NetworkEvent::from_observation(&observation))
            .is_some())
    }

    /// Pushes a running action and returns the id the parent keeps until the
    /// action settles. An id is unique for this page's lifetime, across
    /// document generations, so a stale finish cannot hit a new action.
    pub fn start_action(
        &mut self,
        document: DocumentId,
        kind: ActionKind,
        at_ms: u64,
    ) -> Result<ActionId, FeedError> {
        self.accept(document)?;
        let id = ActionId(self.next_action);
        self.next_action = self.next_action.saturating_add(1);
        self.actions.push(ActionEvent {
            id,
            kind,
            status: ActionStatus::Running,
            started_at_ms: at_ms,
            completed_at_ms: None,
            effects: None,
        });
        Ok(id)
    }

    /// Settles a running action. The first terminal result wins; a second
    /// attempt returns `AlreadyFinished` rather than rewriting history.
    pub fn finish_action(
        &mut self,
        document: DocumentId,
        id: ActionId,
        outcome: ActionOutcome,
        effects: Option<ActionEffects>,
        at_ms: u64,
    ) -> FinishOutcome {
        if let Err(error) = self.accept(document) {
            return FinishOutcome::Rejected(error);
        }
        if let Some(event) = self.actions.iter_mut().find(|event| event.id == id) {
            if event.status != ActionStatus::Running {
                return FinishOutcome::AlreadyFinished;
            }
            event.status = outcome.status();
            event.completed_at_ms = Some(at_ms);
            event.effects = effects;
            return FinishOutcome::Updated;
        }
        if id.0 < self.next_action {
            FinishOutcome::Evicted
        } else {
            FinishOutcome::Unknown
        }
    }

    /// The page is gone: clear everything and refuse later feeds. `PanelPage`'s
    /// drop calls this before it releases the DevTools observer, so no event
    /// can arrive after the page's state is gone.
    pub fn close(&mut self) {
        if self.closed {
            return;
        }
        self.closed = true;
        self.document = None;
        self.clear_events();
    }

    /// A non-draining copy for the bridge, including the exact drop counts so
    /// the caller can say what was omitted.
    pub fn snapshot(&self) -> DiagnosticsSnapshot {
        DiagnosticsSnapshot {
            page: self.page,
            document: self.document,
            closed: self.closed,
            console: self.console.to_vec(),
            console_dropped: self.console.dropped(),
            network: self.network.to_vec(),
            network_dropped: self.network.dropped(),
            actions: self.actions.to_vec(),
            actions_dropped: self.actions.dropped(),
        }
    }

    fn accept(&self, document: DocumentId) -> Result<(), FeedError> {
        if self.closed {
            return Err(FeedError::Closed);
        }
        match self.document {
            None => Err(FeedError::NoDocument),
            Some(current) if current != document => Err(FeedError::StaleDocument),
            Some(_) => Ok(()),
        }
    }

    fn clear_events(&mut self) {
        self.console.clear();
        self.network.clear();
        self.actions.clear();
    }
}

/// The bridge's read of one page: safe events and exact truncation counts.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DiagnosticsSnapshot {
    pub page: PageId,
    pub document: Option<DocumentId>,
    pub closed: bool,
    pub console: Vec<ConsoleEvent>,
    pub console_dropped: u64,
    pub network: Vec<NetworkEvent>,
    pub network_dropped: u64,
    pub actions: Vec<ActionEvent>,
    pub actions_dropped: u64,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn page(raw: u64) -> PageId {
        PageId::new(raw)
    }

    fn console(source: Option<&str>, message_bytes: usize) -> ConsoleObservation<'_> {
        ConsoleObservation {
            level: 4,
            kind: ConsoleKind::Message,
            source,
            line: 12,
            column: 3,
            message_bytes,
            at_ms: 1_000,
        }
    }

    fn network(url: &str) -> NetworkObservation<'_> {
        NetworkObservation {
            url,
            method: "POST",
            status: Some(201),
            failed: false,
            error: None,
            resource_type: Some("XHR"),
            mime: Some("application/json; charset=\"SYNTHETIC\""),
            at_ms: 1_100,
            duration_ms: Some(42),
        }
    }

    #[test]
    fn bounded_buffer_keeps_newest_and_counts_what_it_dropped() {
        let mut buffer = BoundedBuffer::new(3);
        assert_eq!(buffer.push(1), None);
        assert_eq!(buffer.push(2), None);
        assert_eq!(buffer.push(3), None);
        assert_eq!(buffer.push(4), Some(1));
        assert_eq!(buffer.len(), 3);
        assert_eq!(buffer.iter().copied().collect::<Vec<_>>(), vec![2, 3, 4]);
        assert_eq!(buffer.dropped(), 1);
        assert!(buffer.truncated());

        buffer.clear();
        assert!(buffer.is_empty());
        assert_eq!(buffer.dropped(), 0);
        assert!(!buffer.truncated());

        let mut nothing = BoundedBuffer::new(0);
        assert_eq!(nothing.push("entry"), Some("entry"));
        assert_eq!(nothing.len(), 0);
        assert_eq!(nothing.dropped(), 1);
    }

    #[test]
    fn cef_severities_and_cdp_names_fall_back_safely() {
        for (raw, expected) in [
            (0, ConsoleLevel::Info),
            (1, ConsoleLevel::Verbose),
            (2, ConsoleLevel::Info),
            (3, ConsoleLevel::Warning),
            (4, ConsoleLevel::Error),
            (5, ConsoleLevel::Fatal),
            (99, ConsoleLevel::Unknown),
            (6, ConsoleLevel::Unknown),
        ] {
            assert_eq!(ConsoleLevel::from_cef(raw), expected, "{raw}");
        }

        assert_eq!(HttpMethod::parse("delete"), HttpMethod::Delete);
        assert_eq!(HttpMethod::parse("brew"), HttpMethod::Other);
        assert_eq!(ResourceKind::from_cdp("Fetch"), ResourceKind::Fetch);
        assert_eq!(ResourceKind::from_cdp("Preflight"), ResourceKind::Other);
        assert_eq!(
            MimeClass::from_header("text/html; charset=\"SYNTHETIC\""),
            MimeClass::Html
        );
        assert_eq!(
            MimeClass::from_header("application/vnd.api+json"),
            MimeClass::Json
        );
        assert_eq!(MimeClass::from_header(""), MimeClass::Other);
        assert_eq!(ConsoleKind::Exception.as_str(), "exception");
        assert_eq!(ActionKind::from_name("goBack"), ActionKind::Back);
        assert_eq!(ActionKind::from_name("made up"), ActionKind::Other);
    }

    #[test]
    fn a_new_generation_clears_and_an_old_one_cannot_feed() {
        let mut state = PageDiagnostics::new(page(7), Limits::new(8, 8, 8));
        let first = state.begin_document(1).unwrap();
        state
            .record_console(first, console(Some("https://example.invalid/app.js"), 120))
            .unwrap();
        state
            .record_network(
                first,
                network("https://example.invalid/api/items?token=SYNTHETIC"),
            )
            .unwrap();
        state.start_action(first, ActionKind::Click, 1_200).unwrap();
        assert_eq!(state.snapshot().console.len(), 1);
        assert_eq!(state.snapshot().network.len(), 1);
        assert_eq!(state.snapshot().actions.len(), 1);

        let second = state.begin_document(2).unwrap();
        assert_eq!(second.generation(), 2);
        assert_eq!(second.page(), page(7));
        let cleared = state.snapshot();
        assert_eq!(cleared.document, Some(second));
        assert!(cleared.console.is_empty());
        assert!(cleared.network.is_empty());
        assert!(cleared.actions.is_empty());
        assert_eq!(cleared.console_dropped, 0);
        assert_eq!(cleared.network_dropped, 0);
        assert_eq!(cleared.actions_dropped, 0);

        assert_eq!(
            state.record_console(first, console(None, 1)),
            Err(FeedError::StaleDocument)
        );
        assert_eq!(
            state.record_network(first, network("https://example.invalid/")),
            Err(FeedError::StaleDocument)
        );
        assert_eq!(
            state.start_action(first, ActionKind::Click, 1_300),
            Err(FeedError::StaleDocument)
        );

        // The same generation is idempotent, so a duplicate callback does not
        // erase the live document.
        state.record_console(second, console(None, 2)).unwrap();
        assert_eq!(state.begin_document(2).unwrap(), second);
        assert_eq!(state.snapshot().console.len(), 1);

        // A delayed older load-start cannot take the page back.
        assert_eq!(
            state.begin_document(1),
            Err(DocumentChangeError::StaleGeneration)
        );
        assert_eq!(state.snapshot().document, Some(second));
        assert_eq!(state.snapshot().console.len(), 1);
    }

    #[test]
    fn a_document_from_another_page_is_refused() {
        let mut first = PageDiagnostics::new(page(1), Limits::default());
        let mut second = PageDiagnostics::new(page(2), Limits::default());
        let first_document = first.begin_document(1).unwrap();
        let second_document = second.begin_document(1).unwrap();
        second
            .record_console(second_document, console(None, 1))
            .unwrap();

        assert_eq!(
            second.record_console(first_document, console(None, 2)),
            Err(FeedError::StaleDocument)
        );
        assert_eq!(
            second.record_network(first_document, network("https://example.invalid/")),
            Err(FeedError::StaleDocument)
        );
        assert_eq!(second.snapshot().console.len(), 1);
        assert_eq!(second.snapshot().network.len(), 0);
        assert_eq!(second_document.page(), page(2));
        assert_eq!(first_document.page(), page(1));
    }

    #[test]
    fn console_keeps_metadata_but_never_text_or_a_source_path() {
        let mut state = PageDiagnostics::new(page(3), Limits::default());
        let document = state.begin_document(1).unwrap();
        let observation = console(
            Some(
                "https://alice:synthetic-password@example.invalid:8443/app.js?token=SYNTHETIC#frag",
            ),
            987,
        );
        state.record_console(document, observation).unwrap();

        let event = &state.snapshot().console[0];
        assert_eq!(event.level(), ConsoleLevel::Error);
        assert_eq!(event.kind(), ConsoleKind::Message);
        assert_eq!(
            event.source().unwrap().as_str(),
            "https://example.invalid:8443"
        );
        assert_eq!(event.line(), 12);
        assert_eq!(event.column(), 3);
        assert_eq!(event.message_bytes(), 987);
        assert_eq!(event.at_ms(), 1_000);

        let debug = format!("{event:?}");
        for absent in [
            "alice",
            "synthetic-password",
            "/app.js",
            "token=",
            "SYNTHETIC",
            "frag",
        ] {
            assert!(!debug.contains(absent), "{absent} leaked: {debug}");
        }

        let exception = ConsoleObservation {
            level: 4,
            kind: ConsoleKind::Exception,
            source: Some("https://example.invalid/errors.js"),
            line: 4,
            column: 9,
            message_bytes: 64,
            at_ms: 1_050,
        };
        state.record_console(document, exception).unwrap();
        let event = &state.snapshot().console[1];
        assert_eq!(event.kind(), ConsoleKind::Exception);
        assert_eq!(event.line(), 4);
        assert_eq!(event.column(), 9);
    }

    #[test]
    fn network_metadata_is_allowlisted_and_headers_bodies_and_cookies_have_no_field() {
        let mut state = PageDiagnostics::new(page(4), Limits::default());
        let document = state.begin_document(1).unwrap();
        state
            .record_network(
                document,
                network(
                    "https://alice:synthetic-password@private.example.invalid:8443/account/reset/SYNTHETIC?access_token=SECRET#frag",
                ),
            )
            .unwrap();

        let event = &state.snapshot().network[0];
        assert_eq!(
            event.origin().unwrap().as_str(),
            "https://private.example.invalid:8443"
        );
        assert_eq!(event.method(), HttpMethod::Post);
        assert_eq!(event.status(), Some(201));
        assert!(!event.failed());
        assert_eq!(event.failure(), None);
        assert_eq!(event.resource(), ResourceKind::Xhr);
        assert_eq!(event.mime(), Some(MimeClass::Json));
        assert_eq!(event.at_ms(), 1_100);
        assert_eq!(event.duration_ms(), Some(42));

        let debug = format!("{event:?}");
        for absent in [
            "alice",
            "synthetic-password",
            "/account",
            "SYNTHETIC",
            "access_token",
            "SECRET",
            "frag",
            "charset",
            "application/json",
        ] {
            assert!(!debug.contains(absent), "{absent} leaked: {debug}");
        }

        // A failed request classifies Chromium's text; the text itself (which
        // can quote the failed URL whole) is never stored.
        let failed = NetworkObservation {
            url: "data:text/html,<input value=SYNTHETIC>",
            method: "get",
            status: None,
            failed: true,
            error: Some(
                "net::ERR_CERT_AUTHORITY_INVALID at https://user:pass@private.example.invalid/?token=SECRET",
            ),
            resource_type: Some("Document"),
            mime: None,
            at_ms: 1_200,
            duration_ms: None,
        };
        state.record_network(document, failed).unwrap();
        let event = &state.snapshot().network[1];
        assert_eq!(event.origin().unwrap().as_str(), "data:");
        assert!(event.failed());
        assert_eq!(event.failure(), Some(NetworkFailure::Certificate));
        assert_eq!(event.status(), None);
        let debug = format!("{event:?}");
        for absent in ["SYNTHETIC", "user:pass", "SECRET", "ERR_CERT"] {
            assert!(!debug.contains(absent), "{absent} leaked: {debug}");
        }

        // Invalid statuses and unfamiliar spellings fall back to safe values.
        let odd = NetworkObservation {
            url: "https://example.invalid/",
            method: "BREW",
            status: Some(999),
            failed: false,
            error: None,
            resource_type: Some("MadeUpType"),
            mime: Some("application/x-made-up"),
            at_ms: 1_300,
            duration_ms: Some(u64::MAX),
        };
        state.record_network(document, odd).unwrap();
        let event = &state.snapshot().network[2];
        assert_eq!(event.status(), None);
        assert_eq!(event.method(), HttpMethod::Other);
        assert_eq!(event.resource(), ResourceKind::Other);
        assert_eq!(event.mime(), Some(MimeClass::Other));
        assert_eq!(event.duration_ms(), Some(u32::MAX));
    }

    #[test]
    fn action_timeline_is_bounded_and_only_the_first_finish_wins() {
        let mut state = PageDiagnostics::new(page(5), Limits::new(4, 4, 2));
        let document = state.begin_document(1).unwrap();
        let first = state.start_action(document, ActionKind::Click, 10).unwrap();
        let second = state.start_action(document, ActionKind::Type, 11).unwrap();
        let third = state
            .start_action(document, ActionKind::Evaluate, 12)
            .unwrap();
        assert_eq!(state.snapshot().actions_dropped, 1);

        assert_eq!(
            state.finish_action(document, first, ActionOutcome::Succeeded, None, 13),
            FinishOutcome::Evicted
        );
        let effects = ActionEffects {
            navigated_to: Origin::parse(
                "https://private.example.invalid/next?token=SYNTHETIC#frag",
            ),
            loading: false,
            load_failed: false,
            opened_tabs: 1,
            popups: 0,
            downloads: 0,
            blocked_print: false,
            settled: true,
        };
        assert_eq!(
            state.finish_action(document, third, ActionOutcome::Succeeded, Some(effects), 14),
            FinishOutcome::Updated
        );
        assert_eq!(
            state.finish_action(document, third, ActionOutcome::Failed, None, 15),
            FinishOutcome::AlreadyFinished
        );
        assert_eq!(
            state.finish_action(document, ActionId(99), ActionOutcome::Failed, None, 16),
            FinishOutcome::Unknown
        );

        let snapshot = state.snapshot();
        assert_eq!(snapshot.actions.len(), 2);
        assert_eq!(snapshot.actions[0].id(), second);
        assert_eq!(snapshot.actions[0].status(), ActionStatus::Running);
        assert_eq!(snapshot.actions[1].id(), third);
        assert_eq!(snapshot.actions[1].status(), ActionStatus::Succeeded);
        assert_eq!(snapshot.actions[1].started_at_ms(), 12);
        assert_eq!(snapshot.actions[1].completed_at_ms(), Some(14));
        let effects = snapshot.actions[1].effects().unwrap();
        assert_eq!(
            effects.navigated_to.as_ref().unwrap().as_str(),
            "https://private.example.invalid"
        );
        assert!(effects.settled);
        assert!(!format!("{effects:?}").contains("SYNTHETIC"));
    }

    #[test]
    fn closing_clears_and_refuses_every_later_feed() {
        let mut state = PageDiagnostics::new(page(6), Limits::default());
        let document = state.begin_document(3).unwrap();
        state.record_console(document, console(None, 1)).unwrap();
        state
            .record_network(document, network("https://example.invalid/"))
            .unwrap();
        let action = state.start_action(document, ActionKind::Click, 1).unwrap();
        state.finish_action(document, action, ActionOutcome::Succeeded, None, 2);

        state.close();
        assert!(state.is_closed());
        let snapshot = state.snapshot();
        assert!(snapshot.closed);
        assert_eq!(snapshot.document, None);
        assert!(snapshot.console.is_empty());
        assert!(snapshot.network.is_empty());
        assert!(snapshot.actions.is_empty());
        assert_eq!(snapshot.page, page(6));

        assert_eq!(
            state.record_console(document, console(None, 1)),
            Err(FeedError::Closed)
        );
        assert_eq!(
            state.record_network(document, network("https://example.invalid/")),
            Err(FeedError::Closed)
        );
        assert_eq!(
            state.start_action(document, ActionKind::Click, 3),
            Err(FeedError::Closed)
        );
        assert_eq!(
            state.finish_action(document, action, ActionOutcome::Failed, None, 4),
            FinishOutcome::Rejected(FeedError::Closed)
        );
        assert_eq!(state.begin_document(4), Err(DocumentChangeError::Closed));
        state.close();
    }

    #[test]
    fn origins_drop_userinfo_path_query_fragment_and_payloads() {
        let cases: &[(&str, Option<&str>)] = &[
            (
                "https://user:pass@example.invalid:8443/path?token=SYNTHETIC#frag",
                Some("https://example.invalid:8443"),
            ),
            (
                "HTTPS://Example.Invalid:443/",
                Some("https://example.invalid"),
            ),
            (
                "wss://EXAMPLE.invalid:443/socket",
                Some("wss://example.invalid"),
            ),
            (
                "http://[2001:DB8::1]:8080/x?q=SECRET",
                Some("http://[2001:db8::1]:8080"),
            ),
            ("https://[2001:db8::1]:443/", Some("https://[2001:db8::1]")),
            (
                "https://example.invalid./path",
                Some("https://example.invalid"),
            ),
            (
                "https://example.invalid:65535/",
                Some("https://example.invalid:65535"),
            ),
            ("data:text/html,<form>SYNTHETIC</form>", Some("data:")),
            ("blob:https://example.invalid/123", Some("blob:")),
            ("file:///Users/example/private.txt", Some("file:")),
            ("about:blank", Some("about:")),
            ("javascript:alert('SYNTHETIC')", Some("javascript:")),
            (
                "\u{1}https://example.invalid/",
                Some("https://example.invalid"),
            ),
            ("//example.invalid/path", None),
            ("https://exa mple.invalid/", None),
            ("https://example.invalid:70000/", None),
            ("https://example.invalid:0/", None),
            ("https://example.invalid:abc/", None),
            ("https:///path", None),
            ("https://user@/path", None),
            ("https://", None),
            ("not a url", None),
        ];
        for (input, expected) in cases {
            assert_eq!(
                Origin::parse(input)
                    .map(|origin| origin.as_str().to_owned())
                    .as_deref(),
                *expected,
                "{input}"
            );
        }

        let overlong = format!("https://{}.invalid/", "a".repeat(MAX_ORIGIN_CHARS));
        assert!(Origin::parse(&overlong).is_none());
    }

    #[test]
    fn a_page_with_no_document_refuses_feeds_until_one_is_named() {
        let mut state = PageDiagnostics::new(page(8), Limits::default());
        let document = DocumentId {
            page: page(8),
            generation: 1,
        };
        assert_eq!(
            state.record_console(document, console(None, 1)),
            Err(FeedError::NoDocument)
        );
        assert_eq!(
            state.record_network(document, network("https://example.invalid/")),
            Err(FeedError::NoDocument)
        );
        assert_eq!(
            state.start_action(document, ActionKind::Click, 1),
            Err(FeedError::NoDocument)
        );
    }
}

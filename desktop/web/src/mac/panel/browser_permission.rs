// SEC-04's native Browser permission adapter: a pure decision and lease
// boundary. It does not draw a prompt, call CEF, touch an OS device, open a
// site, or change a click. The parent maps a native permission callback into
// `Request`, the app's selected Browser page into `SelectedContext`, and a
// person/OS answer into `LeaseBook::grant`; `LeaseBook::decide` is the only
// place a request can become an allow.
//
// The product at 34ed44abd has no permission route besides CEF's defaults:
//
// - `PanelClient` and `PreviewClient` return request, life-span, load,
//   display, context-menu, download, drag, dialog, file, focus and find
//   handlers, but no `permission_handler`
//   (`desktop/web/src/mac/panel.rs:1545-1639` in that commit). cef-rs leaves
//   `Client::permission_handler` as `None`
//   (`cef-156.7.0+156.0.31/src/bindings/x86_64_apple_darwin.rs:27962-27965`).
// - Every panel page uses `RuntimeStyle::ALLOY`
//   (`desktop/web/src/mac/panel.rs:395`). CEF documents the Alloy defaults as
//   deny for media and `CEF_PERMISSION_RESULT_IGNORE` for prompts
//   (`include/cef_permission_handler.h:90-110, 112-146` at e603d97d).
// - `prompts.rs:38-55` says SEC-04 is separate and unresolved;
//   `cef_file_handlers.rs:66-67` says site/OS permissions stay in their
//   existing handlers. No such handler exists in this tree.
// - Preview pages already deny camera, microphone, geolocation and the
//   clipboard through their `Permissions-Policy`
//   (`desktop/web/src/preview_rules.rs:150-153`). That route must stay closed;
//   this boundary is for the Browser page, not `Kind::Preview`.
//
// Sources, read at their pinned commits:
//
// - T3 Code `apps/desktop/src/preview/BrowserSession.ts` at
//   `46c0db9b2753a4b3501c039be16ff0bac8d86000`: allowed preview permissions
//   at 30-37, origin parsing at 115-123, one prompt at 363-411, per-origin
//   and per-device decisions at 727-869, and both permission handlers at
//   870-923. Its tests, `BrowserSession.test.ts` in the same directory, cover
//   both handlers at 363-416, per-origin clipboard/geolocation at 450-501,
//   per-device media at 503-554, stale answers while a prompt or OS check is
//   open at 731-812, and profile resets at 660-729. T3 is MIT, (c) 2026 T3
//   Tools Inc.; the notice is `desktop/gpui/src/browser_direct/T3-LICENSE`
//   and `docs/third-party/t3-code-MIT.txt`.
// - Orca `src/main/browser/site-settings/permissions/
//   browser-session-permission-handlers.ts` at
//   `1d0435cbba5ac4665fe71b2db2e3486fb2920005`: remote-driven clipboard at
//   30-40, the request handler at 94-185 and the check handler at 186-224.
//   Its pure helpers are `browser-site-permission-policy.ts:6-56`,
//   `browser-site-permission-prompt.ts:13-32` (an ambiguous frame walk
//   returns null), 36-60, 62-108, and `browser-site-permission-memory.ts:1-69`.
//   Orca is MIT, (c) 2026 Lovecast Inc.; the notice is
//   `desktop/gpui/src/browser_direct/ORCA-LICENSE`.
// - CEF `include/cef_permission_handler.h` and
//   `include/internal/cef_types.h` at
//   `e603d97dd5cb8b0e37d8f1daa2bc5c7eab1aa7a5` (156.0.8078.100), plus the
//   cef 156.7.0+156.0.31 bindings this build actually uses.
//
// What is transplanted is the portable decision, never the Electron wrapper.
// No source text is copied; these are independent Rust types.
// T3's and Orca's `setPermissionRequestHandler`/`setPermissionCheckHandler`,
// `WebContents`, `Session`, `systemPreferences`, `BrowserWindow` and i18n
// dialogs are Electron-specific. What carries over:
//
// - a decision is scoped to an exact origin and permission (T3 727-869,
//   Orca 62-108);
// - camera and microphone are separate devices, and an empty device list
//   never grants (T3 782-789, Orca policy 44-53);
// - an answer to an older request cannot restore a decision after a reset
//   (T3's media `resets`/`isStale` at 790-805 and 862-866);
// - a frame origin that is not exactly the page's is refused rather than
//   guessed (Orca's `origins.size === 1` at 21-31 and `mayAsk` at 36-47).
//
// What is deliberately not transplanted: T3 falls back from a missing
// `securityOrigin` to `requestingUrl`, and Orca resolves a permission notice
// from `requestingUrl` while allowing a `webContents?.getURL()` fallback. This
// boundary has no page URL, path, query, fragment or DOM value at all. The
// origin is CEF's native `requesting_origin`; profile, window, page and
// document are the app's own records. A source-only URL cannot become an owner
// here.
//
// T3 and Orca also remember an origin's answer across reloads and selections
// (T3's clipboard and geolocation for the session and media until cookies
// clear; Orca's per profile or partition). A lease here is bound to the
// selected page's document and generation, so a reload or a tab switch needs
// a new lease. That is a deliberate difference for an embedded agent browser:
// the
// parent can re-grant immediately from its own `Authority::ExistingSite` store
// without asking, while an old decision cannot leak into a new context on its
// own.
//
// Invariants:
//
// - Only a `ContextKind::Browser` selected context may be granted. Patch,
//   Convex and Preview are `Restricted` and are refused before lease lookup.
// - `Request` has no page-supplied field. `profile`, `window`, `page` and
//   `document` are app identities captured from the `PanelPage` that owns the
//   CEF browser; `browser` and `frame` are CEF identifiers; `origin` is CEF's
//   `requesting_origin`; `callback` is CEF's requested bits. A caller that
//   cannot supply all of them must refuse, not fill one in from a URL.
// - A lease is for one exact profile + window + page + browser + origin, one
//   document, one ownership generation, and one permission scope. A different
//   document, generation, origin, page, profile, window or browser cannot use
//   it.
// - Only the requested bits are returned. A lease may cover a superset (the
//   person allowed camera and microphone, then the page asks for camera); the
//   allowance still carries only the requested subset, and CEF's media
//   callback receives exactly the required bits. Media and prompt scopes never
//   cross.
// - Unsupported or empty types, no selected context, ambiguous contexts,
//   restricted contexts, cross-origin frames and main-frame mismatches return
//   `Decision::Default`. That means "return false from the CEF handler and
//   leave Chromium's current default alone". It never means "allow". A page
//   with no lease is therefore neither newly denied nor newly allowed: it gets
//   exactly the behavior it had before this module existed.
// - A grant requires an app-supplied `Authority`, and there is deliberately no
//   agent variant. SEC-04 is the existing site/OS authority, not a new blanket
//   grant an agent can request.
//
// Signed loopback/fake media acceptance (parent test, not run by this module):
//
// 1. Build the signed macOS app and its helpers with the pinned CEF and a
//    dedicated test profile root. Verify the bundle and helpers with
//    `codesign --verify --deep --strict` first; this is the signed app, not a
//    debug binary. Do not use a production profile.
// 2. Serve a loopback HTTPS page whose script calls
//    `navigator.mediaDevices.getUserMedia({audio:true, video:true})`. Give
//    Chromium only `--use-fake-device-for-media-stream` (and optionally
//    `--use-file-for-fake-video-capture=...`). Do not use
//    `--use-fake-ui-for-media-stream` and do not use `--enable-media-stream`:
//    the former auto-answers the UI and the latter suppresses this callback
//    entirely (`include/cef_permission_handler.h:98-100`).
// 3. The test's fake app prompt answers Allow for the selected page. The
//    parent calls `LeaseBook::grant` with `Authority::Person`, the exact
//    `SelectedContext`, `Scope::Media(AUDIO | VIDEO)` and a short TTL. Assert
//    that CEF reported the same browser, frame and loopback origin, that the
//    callback is settled once, and that the page gets one fake audio and one
//    fake video track. No physical camera/microphone and no TCC prompt.
// 4. In the same document, a second `getUserMedia` must reuse the lease with
//    no second grant. Reload (new document), switch tab (new page), open a
//    second profile, navigate the main frame cross-origin (new origin) and
//    request from a cross-origin iframe: each must return `Default` and must
//    not reuse the old lease.
// 5. Exercise deny, expiry and tab close: the callback must be settled once,
//    a cleared or expired lease cannot allow, and no camera/microphone
//    indicator or OS prompt appears. This is a signed-app design only; it is
//    listed here so the parent's test is not replaced by a fake unit test.
//
// Parent wiring (not done here): add `mod browser_permission;` beside
// `mod prompts;`; return a permission handler only for a `Kind::Browser` page
// (Patch and Convex keep none, and a `Restricted` selected context is refused
// here as well); pass the native callback values and the selected
// `SelectedContext` into `Request` and `SelectedContext`; the selected origin
// can be `panel_rules::site(&committed_page_url)` parsed by `Origin::parse`
// (never the full URL, which `Origin::parse` refuses); on `Decision::Allow`
// return true and call `MediaAccessCallback::cont(bits)` or
// `PermissionPromptCallback::cont(ACCEPT)` exactly once; on
// `Decision::Default` return false without touching the callback.
#![allow(
    dead_code,
    reason = "the parent wires the CEF adapter; these types are the standalone pure boundary"
)]

use std::collections::BTreeMap;
use std::fmt;
use std::time::{Duration, Instant};

/// How many live leases the book keeps. The cap is above one page's realistic
/// scopes (fifteen non-empty media sets and the seven individual prompt types)
/// and still bounds a long session.
pub const MAX_LEASES: usize = 64;

/// The longest a decision may be reused. A lease is a permission decision,
/// not an open-ended site setting; the parent renews it after its own check.
pub const MAX_LEASE_TTL: Duration = Duration::from_secs(10 * 60);

macro_rules! native_key {
    ($(#[$meta:meta])* $name:ident) => {
        $(#[$meta])*
        #[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
        pub struct $name(u64);

        impl $name {
            /// The app's stable identity for this object, minted from its own
            /// registry. Never derive it from a URL, a page string, a hash, or
            /// a value reused after the object closed.
            pub const fn new(raw: u64) -> Self {
                Self(raw)
            }

            /// The raw app identity, for the parent's records and logs.
            pub const fn get(self) -> u64 {
                self.0
            }
        }
    };
}

native_key! {
    /// One app-owned Browser profile (the default/shared one included).
    ProfileKey
}
native_key! {
    /// One native window. A page in another window is not this page.
    WindowKey
}
native_key! {
    /// One `PanelPage`, unique for the life of the app.
    PageKey
}
native_key! {
    /// One committed main-frame document in a page.
    DocumentKey
}
native_key! {
    /// CEF's `Browser::identifier`, supplied by the callback.
    BrowserKey
}
native_key! {
    /// CEF's `Frame::identifier`, supplied by the callback.
    FrameKey
}

/// A canonical `http`/`https` origin: scheme and host lowercased, the default
/// port removed, no path, query, fragment, userinfo or opaque value. CEF's
/// `requesting_origin` is parsed into this; the app stores the same form for
/// its selected page.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Origin(String);

/// Why an origin string was not accepted. The text is static and carries no
/// URL, so a refusal can be logged without leaking the page.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OriginError {
    Empty,
    Whitespace,
    NoScheme,
    Scheme,
    Path,
    UserInfo,
    Host,
    AmbiguousHost,
    Port,
}

impl OriginError {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Empty => "the origin is empty",
            Self::Whitespace => "the origin has surrounding whitespace",
            Self::NoScheme => "the origin has no scheme",
            Self::Scheme => "the origin is not http or https",
            Self::Path => "the origin has a path, query or fragment",
            Self::UserInfo => "the origin has userinfo",
            Self::Host => "the origin host is malformed",
            Self::AmbiguousHost => "the origin has an unbracketed IPv6 host",
            Self::Port => "the origin port is malformed",
        }
    }
}

impl Origin {
    /// Parse CEF's native origin. Only a named `http`/`https` origin is
    /// accepted: `null`, `file:`, `data:`, `blob:` and a frame URL with a path
    /// are refused rather than promoted to the page's site.
    pub fn parse(raw: &str) -> Result<Self, OriginError> {
        if raw.is_empty() {
            return Err(OriginError::Empty);
        }
        if raw.trim() != raw {
            return Err(OriginError::Whitespace);
        }
        let (scheme, rest) = raw.split_once("://").ok_or(OriginError::NoScheme)?;
        let scheme = scheme.to_ascii_lowercase();
        if scheme != "http" && scheme != "https" {
            return Err(OriginError::Scheme);
        }
        if rest.is_empty() || rest.contains('/') || rest.contains('?') || rest.contains('#') {
            return Err(OriginError::Path);
        }
        if rest.contains('@') {
            return Err(OriginError::UserInfo);
        }
        let (host, raw_port) = if let Some(after_bracket) = rest.strip_prefix('[') {
            let (inside, after) = after_bracket.split_once(']').ok_or(OriginError::Host)?;
            if inside.is_empty()
                || inside.contains('%')
                || !inside.contains(':')
                || !inside
                    .bytes()
                    .all(|byte| byte.is_ascii_hexdigit() || byte == b':' || byte == b'.')
            {
                return Err(OriginError::Host);
            }
            let port = match after {
                "" => None,
                _ => Some(after.strip_prefix(':').ok_or(OriginError::Port)?),
            };
            (format!("[{}]", inside.to_ascii_lowercase()), port)
        } else {
            let (raw_host, port) = match rest.rsplit_once(':') {
                Some((host, port)) if !host.contains(':') => (host, Some(port)),
                Some(_) => return Err(OriginError::AmbiguousHost),
                None => (rest, None),
            };
            (normalize_host(raw_host)?, port)
        };
        let default_port = if scheme == "https" { 443 } else { 80 };
        let port = match raw_port {
            Some(raw) => {
                if raw.is_empty() || !raw.bytes().all(|byte| byte.is_ascii_digit()) {
                    return Err(OriginError::Port);
                }
                let port: u16 = raw.parse().map_err(|_| OriginError::Port)?;
                if port == 0 {
                    return Err(OriginError::Port);
                }
                Some(port)
            }
            None => None,
        };
        let mut value = String::with_capacity(scheme.len() + host.len() + 8);
        value.push_str(&scheme);
        value.push_str("://");
        value.push_str(&host);
        if let Some(port) = port.filter(|port| *port != default_port) {
            value.push(':');
            value.push_str(&port.to_string());
        }
        Ok(Self(value))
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

fn normalize_host(raw: &str) -> Result<String, OriginError> {
    if raw.is_empty() || raw.len() > 253 || raw.ends_with('.') {
        return Err(OriginError::Host);
    }
    if !raw
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_'))
    {
        return Err(OriginError::Host);
    }
    if raw
        .split('.')
        .any(|label| label.is_empty() || label.starts_with('-') || label.ends_with('-'))
    {
        return Err(OriginError::Host);
    }
    Ok(raw.to_ascii_lowercase())
}

/// Which CEF callback supplied a request. Media and prompt callbacks carry
/// different CEF types and must never share an answer or a lease.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Callback {
    /// `CefPermissionHandler::OnRequestMediaAccessPermission`, as
    /// `cef_media_access_permission_types_t` bits.
    Media(u32),
    /// `CefPermissionHandler::OnShowPermissionPrompt`, as
    /// `cef_permission_request_types_t` bits.
    Prompt(u32),
}

/// What CEF's callback proved about the frame. The prompt callback has no
/// frame argument, so it is `BrowserOnly`; inventing one would be worse than
/// checking the browser and origin.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FrameEvidence {
    Main { frame: FrameKey },
    Sub { frame: FrameKey },
    BrowserOnly,
}

/// CEF's media bits. The values match `cef_media_access_permission_types_t`
/// at e603d97d; a name is kept here so the pure module has no CEF dependency.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct MediaPermissions(u32);

impl MediaPermissions {
    pub const NONE: Self = Self(0);
    /// `CEF_MEDIA_PERMISSION_DEVICE_AUDIO_CAPTURE`.
    pub const AUDIO: Self = Self(1 << 0);
    /// `CEF_MEDIA_PERMISSION_DEVICE_VIDEO_CAPTURE`.
    pub const VIDEO: Self = Self(1 << 1);
    /// `CEF_MEDIA_PERMISSION_DESKTOP_AUDIO_CAPTURE`.
    pub const DESKTOP_AUDIO: Self = Self(1 << 2);
    /// `CEF_MEDIA_PERMISSION_DESKTOP_VIDEO_CAPTURE`.
    pub const DESKTOP_VIDEO: Self = Self(1 << 3);
    pub const ALL: Self = Self((1 << 4) - 1);

    /// Reject zero and any bit this CEF version did not define. A future CEF
    /// bit falls through to Chromium's default rather than becoming an
    /// accidental grant.
    pub fn from_cef(bits: u32) -> Result<Self, PermissionError> {
        if bits == 0 {
            return Err(PermissionError::Empty);
        }
        if bits & !Self::ALL.0 != 0 {
            return Err(PermissionError::Unknown);
        }
        Ok(Self(bits))
    }

    pub const fn bits(self) -> u32 {
        self.0
    }

    pub const fn is_empty(self) -> bool {
        self.0 == 0
    }

    /// Whether this set covers every requested bit. A wider set may cover a
    /// narrower request; the allowance still returns only the requested bits.
    fn covers(self, requested: Self) -> bool {
        self.0 & requested.0 == requested.0
    }
}

/// CEF's `cef_permission_request_types_t` bits this boundary is willing to
/// decide. Camera-stream and microphone-stream prompt bits are deliberately
/// absent: `OnRequestMediaAccessPermission` is their route, and allowing both
/// routes would create two decisions for one device. File-system access,
/// storage, protocol handlers, downloads, fonts, sensors, XR and WebAuthn are
/// also absent; they have their own gates or no route here.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct PermissionTypes(u32);

impl PermissionTypes {
    pub const NONE: Self = Self(0);
    /// `CEF_PERMISSION_TYPE_CLIPBOARD`.
    pub const CLIPBOARD: Self = Self(1 << 4);
    /// `CEF_PERMISSION_TYPE_GEOLOCATION`.
    pub const GEOLOCATION: Self = Self(1 << 8);
    /// `CEF_PERMISSION_TYPE_IDLE_DETECTION`.
    pub const IDLE_DETECTION: Self = Self(1 << 11);
    /// `CEF_PERMISSION_TYPE_NOTIFICATIONS`.
    pub const NOTIFICATIONS: Self = Self(1 << 15);
    /// `CEF_PERMISSION_TYPE_WINDOW_MANAGEMENT`.
    pub const WINDOW_MANAGEMENT: Self = Self(1 << 23);
    /// `CEF_PERMISSION_TYPE_LOCAL_NETWORK`.
    pub const LOCAL_NETWORK: Self = Self(1 << 26);
    /// `CEF_PERMISSION_TYPE_LOOPBACK_NETWORK`.
    pub const LOOPBACK_NETWORK: Self = Self(1 << 27);
    pub const SUPPORTED: Self = Self(
        Self::CLIPBOARD.0
            | Self::GEOLOCATION.0
            | Self::IDLE_DETECTION.0
            | Self::NOTIFICATIONS.0
            | Self::WINDOW_MANAGEMENT.0
            | Self::LOCAL_NETWORK.0
            | Self::LOOPBACK_NETWORK.0,
    );

    /// Reject zero, camera/microphone prompt bits, and any bit outside
    /// `SUPPORTED`. A set with one unsupported bit is refused whole; this
    /// module never partially answers a prompt.
    pub fn from_cef(bits: u32) -> Result<Self, PermissionError> {
        if bits == 0 {
            return Err(PermissionError::Empty);
        }
        if bits & !Self::SUPPORTED.0 != 0 {
            return Err(PermissionError::Unknown);
        }
        Ok(Self(bits))
    }

    pub const fn bits(self) -> u32 {
        self.0
    }

    pub const fn is_empty(self) -> bool {
        self.0 == 0
    }

    fn covers(self, requested: Self) -> bool {
        self.0 & requested.0 == requested.0
    }
}

/// Why a callback's bits could not become a scope. The static text carries no
/// page content.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PermissionError {
    Empty,
    Unknown,
}

impl PermissionError {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Empty => "the callback requested no permission",
            Self::Unknown => "the callback requested a permission this boundary does not decide",
        }
    }
}

/// The exact set a lease may answer. Media and prompt scopes are different
/// types so a prompt lease can never answer a media callback.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Scope {
    Media(MediaPermissions),
    Prompt(PermissionTypes),
}

impl Scope {
    pub const fn is_empty(self) -> bool {
        match self {
            Self::Media(media) => media.is_empty(),
            Self::Prompt(prompt) => prompt.is_empty(),
        }
    }

    pub const fn media(self) -> Option<MediaPermissions> {
        match self {
            Self::Media(media) => Some(media),
            Self::Prompt(_) => None,
        }
    }

    pub const fn prompt(self) -> Option<PermissionTypes> {
        match self {
            Self::Media(_) => None,
            Self::Prompt(prompt) => Some(prompt),
        }
    }

    fn same_kind(self, other: Self) -> bool {
        matches!(
            (self, other),
            (Self::Media(_), Self::Media(_)) | (Self::Prompt(_), Self::Prompt(_))
        )
    }

    fn covers(self, requested: Self) -> bool {
        match (self, requested) {
            (Self::Media(lease), Self::Media(requested)) => lease.covers(requested),
            (Self::Prompt(lease), Self::Prompt(requested)) => lease.covers(requested),
            _ => false,
        }
    }

    fn count_ones(self) -> u32 {
        match self {
            Self::Media(media) => media.bits().count_ones(),
            Self::Prompt(prompt) => prompt.bits().count_ones(),
        }
    }
}

/// One native permission callback, with every identity the parent must have
/// captured before dispatch. `origin` is CEF's `requesting_origin`; it is the
/// only string here, and it is never a page-supplied URL.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Request<'a> {
    pub profile: ProfileKey,
    pub window: WindowKey,
    pub page: PageKey,
    pub document: DocumentKey,
    pub browser: BrowserKey,
    pub frame: FrameEvidence,
    pub origin: &'a str,
    pub callback: Callback,
}

impl Request<'_> {
    fn scope(self) -> Result<Scope, PermissionError> {
        match self.callback {
            Callback::Media(bits) => MediaPermissions::from_cef(bits).map(Scope::Media),
            Callback::Prompt(bits) => PermissionTypes::from_cef(bits).map(Scope::Prompt),
        }
    }
}

/// The app's currently selected Browser page, captured from its own registry,
/// never from the page. `generation` is bumped by the parent on selection,
/// profile binding, document commit or page close, so an old lease cannot
/// outlive the context that justified it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SelectedContext {
    pub profile: ProfileKey,
    pub window: WindowKey,
    pub page: PageKey,
    pub document: DocumentKey,
    pub browser: BrowserKey,
    pub main_frame: FrameKey,
    pub origin: Origin,
    pub kind: ContextKind,
    pub generation: u64,
}

/// Whether the selected page may ever be granted a permission. A Patch,
/// Convex or Preview page is `Restricted`: it is not the public Browser
/// context, and its own guards stay in force.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ContextKind {
    Browser,
    Restricted,
}

/// What allowed a grant. There is no agent variant and no `From<bool>`: SEC-04
/// adopts an existing site or OS authority, not a new blanket grant. The
/// parent must not synthesize this from a Browser tool call.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Authority {
    /// The person answered the app's own permission UI for this exact context.
    Person,
    /// The app's existing per-profile, per-origin site setting already allows
    /// this scope. The parent reads it from its own store, never from the page.
    ExistingSite,
    /// The OS reports an existing grant for this app and device.
    Os,
}

/// Why a lease was not created. The static text carries no page content.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GrantError {
    RestrictedContext,
    EmptyScope,
    TtlZero,
    TtlTooLong,
    TimeOverflow,
    Full,
}

impl GrantError {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::RestrictedContext => "a restricted page cannot hold a Browser permission lease",
            Self::EmptyScope => "the lease has no permission",
            Self::TtlZero => "the lease has no lifetime",
            Self::TtlTooLong => "the lease is longer than this boundary allows",
            Self::TimeOverflow => "the lease deadline is out of range",
            Self::Full => "the permission lease book is full",
        }
    }
}

/// Why a request was left to Chromium's default. Every variant is a refusal;
/// none is a quiet allow.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    InvalidOrigin,
    EmptyPermission,
    UnsupportedPermission,
    UnownedContext,
    AmbiguousContext,
    RestrictedContext,
    StaleDocument,
    CrossOrigin,
    FrameMismatch,
    StaleGeneration,
    ExpiredLease,
    NarrowLease,
    NoLease,
}

impl Refusal {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::InvalidOrigin => "the callback origin is not a named http or https origin",
            Self::EmptyPermission => "the callback requested no permission",
            Self::UnsupportedPermission => {
                "the callback requested a permission this boundary does not decide"
            }
            Self::UnownedContext => "no selected Browser context owns this callback",
            Self::AmbiguousContext => "more than one selected Browser context owns this callback",
            Self::RestrictedContext => "the selected context is a restricted page",
            Self::StaleDocument => "the callback belongs to a different document",
            Self::CrossOrigin => "the callback origin is not the selected page's origin",
            Self::FrameMismatch => "the callback frame does not match the selected page",
            Self::StaleGeneration => "the context changed after the lease was granted",
            Self::ExpiredLease => "the permission lease expired",
            Self::NarrowLease => "the lease does not cover every requested permission",
            Self::NoLease => "no permission lease matches this exact context",
        }
    }
}

/// The one allow value. `scope` is exactly what CEF requested, even when the
/// lease that covered it was wider.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Allowance {
    scope: Scope,
    expires_at: Instant,
}

impl Allowance {
    pub const fn scope(self) -> Scope {
        self.scope
    }

    pub fn expires_at(self) -> Instant {
        self.expires_at
    }
}

/// The result of one callback. `Default` means "return false from the CEF
/// handler"; the callback is untouched and Chromium's current default runs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Decision {
    Allow(Allowance),
    Default(Refusal),
}

impl Decision {
    pub const fn is_allow(self) -> bool {
        matches!(self, Self::Allow(_))
    }

    pub const fn refusal(self) -> Option<Refusal> {
        match self {
            Self::Allow(_) => None,
            Self::Default(refusal) => Some(refusal),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
struct LeaseKey {
    profile: ProfileKey,
    window: WindowKey,
    page: PageKey,
    browser: BrowserKey,
    origin: Origin,
    scope: Scope,
}

#[derive(Clone, Debug)]
struct Lease {
    document: DocumentKey,
    generation: u64,
    expires_at: Instant,
}

/// The current permissions, one exact key each. It has no process-global
/// instance: the parent owns one per Browser page or native window, drops a
/// page's leases with [`LeaseBook::clear_page`], and drops the book with the
/// session.
#[derive(Clone, Debug, Default)]
pub struct LeaseBook {
    leases: BTreeMap<LeaseKey, Lease>,
}

impl LeaseBook {
    pub fn new() -> Self {
        Self::default()
    }

    /// Create a lease after an existing site/OS authority answered. Call this
    /// only from the app's permission answer path; an agent Browser operation
    /// has no `Authority` to pass and must never call it.
    pub fn grant(
        &mut self,
        context: &SelectedContext,
        scope: Scope,
        authority: Authority,
        now: Instant,
        ttl: Duration,
    ) -> Result<(), GrantError> {
        // No agent authority exists to pass. Listing every variant here also
        // makes a future variant a compile error until it is classified.
        let (Authority::Person | Authority::ExistingSite | Authority::Os) = authority;
        if context.kind != ContextKind::Browser {
            return Err(GrantError::RestrictedContext);
        }
        if scope.is_empty() {
            return Err(GrantError::EmptyScope);
        }
        if ttl.is_zero() {
            return Err(GrantError::TtlZero);
        }
        if ttl > MAX_LEASE_TTL {
            return Err(GrantError::TtlTooLong);
        }
        let expires_at = now.checked_add(ttl).ok_or(GrantError::TimeOverflow)?;
        let key = LeaseKey {
            profile: context.profile,
            window: context.window,
            page: context.page,
            browser: context.browser,
            origin: context.origin.clone(),
            scope,
        };
        self.prune(now);
        if !self.leases.contains_key(&key) && self.leases.len() >= MAX_LEASES {
            return Err(GrantError::Full);
        }
        self.leases.insert(
            key,
            Lease {
                document: context.document,
                generation: context.generation,
                expires_at,
            },
        );
        Ok(())
    }

    /// Decide one callback against the currently selected contexts. The caller
    /// passes only contexts that are actually selected (one per native
    /// window); passing every open tab would turn a background tab into an
    /// owner and is not this function's contract.
    pub fn decide(
        &self,
        request: &Request<'_>,
        selected: &[SelectedContext],
        now: Instant,
    ) -> Decision {
        let origin = match Origin::parse(request.origin) {
            Ok(origin) => origin,
            Err(_) => return Decision::Default(Refusal::InvalidOrigin),
        };
        let scope = match request.scope() {
            Ok(scope) => scope,
            Err(PermissionError::Empty) => {
                return Decision::Default(Refusal::EmptyPermission);
            }
            Err(PermissionError::Unknown) => {
                return Decision::Default(Refusal::UnsupportedPermission);
            }
        };
        let context = match selected_context(request, selected) {
            Ok(context) => context,
            Err(refusal) => return Decision::Default(refusal),
        };
        if let Err(refusal) = check_context(request, context, &origin) {
            return Decision::Default(refusal);
        }
        self.decide_lease(request, context, scope, now)
    }

    fn decide_lease(
        &self,
        request: &Request<'_>,
        context: &SelectedContext,
        scope: Scope,
        now: Instant,
    ) -> Decision {
        let mut best: Option<(&Lease, Scope)> = None;
        let mut saw_stale_document = false;
        let mut saw_stale_generation = false;
        let mut saw_expired = false;
        let mut saw_narrow = false;
        for (key, lease) in &self.leases {
            if key.profile != context.profile
                || key.window != context.window
                || key.page != context.page
                || key.browser != context.browser
                || key.origin != context.origin
                || !key.scope.same_kind(scope)
            {
                continue;
            }
            if lease.document != request.document {
                saw_stale_document = true;
                continue;
            }
            if lease.generation != context.generation {
                saw_stale_generation = true;
                continue;
            }
            if lease.expires_at <= now {
                saw_expired = true;
                continue;
            }
            if !key.scope.covers(scope) {
                saw_narrow = true;
                continue;
            }
            let smaller = best
                .as_ref()
                .is_none_or(|(_, best_scope)| key.scope.count_ones() < best_scope.count_ones());
            if smaller {
                best = Some((lease, key.scope));
            }
        }
        if let Some((lease, _)) = best {
            return Decision::Allow(Allowance {
                scope,
                expires_at: lease.expires_at,
            });
        }
        let refusal = if saw_stale_generation {
            Refusal::StaleGeneration
        } else if saw_stale_document {
            Refusal::StaleDocument
        } else if saw_expired {
            Refusal::ExpiredLease
        } else if saw_narrow {
            Refusal::NarrowLease
        } else {
            Refusal::NoLease
        };
        Decision::Default(refusal)
    }

    pub fn len(&self) -> usize {
        self.leases.len()
    }

    pub fn is_empty(&self) -> bool {
        self.leases.is_empty()
    }

    /// Drop expired leases. The parent calls this on its own timer; `grant`
    /// also prunes before it inserts, so a stale book cannot fill up.
    pub fn prune(&mut self, now: Instant) {
        self.leases.retain(|_, lease| lease.expires_at > now);
    }

    /// Drop every lease for one page, when that page closes or its Browser
    /// tab is given back.
    pub fn clear_page(&mut self, page: PageKey) -> usize {
        let before = self.leases.len();
        self.leases.retain(|key, _| key.page != page);
        before - self.leases.len()
    }

    /// Drop every lease, when the app's Browser session ends or its profile
    /// storage is cleared.
    pub fn clear(&mut self) {
        self.leases.clear();
    }
}

fn selected_context<'a>(
    request: &Request<'_>,
    selected: &'a [SelectedContext],
) -> Result<&'a SelectedContext, Refusal> {
    let mut matches = selected.iter().filter(|context| {
        context.profile == request.profile
            && context.window == request.window
            && context.page == request.page
            && context.browser == request.browser
    });
    let context = matches.next().ok_or(Refusal::UnownedContext)?;
    if matches.next().is_some() {
        return Err(Refusal::AmbiguousContext);
    }
    Ok(context)
}

fn check_context(
    request: &Request<'_>,
    context: &SelectedContext,
    origin: &Origin,
) -> Result<(), Refusal> {
    if context.kind != ContextKind::Browser {
        return Err(Refusal::RestrictedContext);
    }
    if context.document != request.document {
        return Err(Refusal::StaleDocument);
    }
    if &context.origin != origin {
        return Err(Refusal::CrossOrigin);
    }
    let frame_mismatch = match request.frame {
        FrameEvidence::Main { frame } => frame != context.main_frame,
        FrameEvidence::Sub { frame } => frame == context.main_frame,
        FrameEvidence::BrowserOnly => false,
    };
    if frame_mismatch {
        return Err(Refusal::FrameMismatch);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn profile() -> ProfileKey {
        ProfileKey::new(1)
    }

    fn window() -> WindowKey {
        WindowKey::new(2)
    }

    fn page() -> PageKey {
        PageKey::new(3)
    }

    fn document() -> DocumentKey {
        DocumentKey::new(4)
    }

    fn browser() -> BrowserKey {
        BrowserKey::new(5)
    }

    fn main_frame() -> FrameKey {
        FrameKey::new(6)
    }

    fn origin() -> Origin {
        Origin::parse("https://example.test").unwrap()
    }

    fn context() -> SelectedContext {
        SelectedContext {
            profile: profile(),
            window: window(),
            page: page(),
            document: document(),
            browser: browser(),
            main_frame: main_frame(),
            origin: origin(),
            kind: ContextKind::Browser,
            generation: 7,
        }
    }

    fn request<'a>(origin: &'a str, callback: Callback) -> Request<'a> {
        Request {
            profile: profile(),
            window: window(),
            page: page(),
            document: document(),
            browser: browser(),
            frame: FrameEvidence::Main {
                frame: main_frame(),
            },
            origin,
            callback,
        }
    }

    fn media(bits: u32) -> Request<'static> {
        request("https://example.test", Callback::Media(bits))
    }

    fn prompt(bits: u32) -> Request<'static> {
        request("https://example.test", Callback::Prompt(bits))
    }

    fn grant_media(book: &mut LeaseBook, bits: u32, now: Instant) {
        let scope = Scope::Media(MediaPermissions::from_cef(bits).unwrap());
        book.grant(
            &context(),
            scope,
            Authority::Person,
            now,
            Duration::from_secs(60),
        )
        .unwrap();
    }

    #[test]
    fn origin_normalizes_default_ports_and_case() {
        assert_eq!(
            Origin::parse("HTTPS://EXAMPLE.TEST:443").unwrap().as_str(),
            "https://example.test"
        );
        assert_eq!(
            Origin::parse("http://127.0.0.1:80").unwrap().as_str(),
            "http://127.0.0.1"
        );
        assert_eq!(
            Origin::parse("http://127.0.0.1:8080").unwrap().as_str(),
            "http://127.0.0.1:8080"
        );
        assert_eq!(
            Origin::parse("https://[::1]:8443").unwrap().as_str(),
            "https://[::1]:8443"
        );
    }

    #[test]
    fn origin_rejects_paths_userinfo_and_opaque_values() {
        for raw in [
            "",
            " null",
            "null",
            "file:///tmp/page",
            "data:text/html,x",
            "https://example.test/",
            "https://example.test/path",
            "https://example.test?q=1",
            "https://example.test#frag",
            "https://user@example.test",
            "https://example.test:0",
            "https://example.test:65536",
            "https://example.test.",
            "https://[::1",
            "https://::1",
            "https://-example.test",
        ] {
            assert!(
                Origin::parse(raw).is_err(),
                "origin should have been refused: {raw:?}"
            );
        }
    }

    #[test]
    fn media_bits_are_validated() {
        assert_eq!(
            MediaPermissions::from_cef(MediaPermissions::AUDIO.bits())
                .unwrap()
                .bits(),
            MediaPermissions::AUDIO.bits()
        );
        assert_eq!(MediaPermissions::from_cef(0), Err(PermissionError::Empty));
        assert_eq!(
            MediaPermissions::from_cef(1 << 20),
            Err(PermissionError::Unknown)
        );
    }

    #[test]
    fn prompt_bits_are_limited() {
        assert_eq!(
            PermissionTypes::from_cef(PermissionTypes::GEOLOCATION.bits())
                .unwrap()
                .bits(),
            PermissionTypes::GEOLOCATION.bits()
        );
        // Camera and microphone prompts are refused: media is their route.
        assert_eq!(
            PermissionTypes::from_cef(1 << 2),
            Err(PermissionError::Unknown)
        );
        // One unsupported bit refuses the whole prompt, never a partial answer.
        assert_eq!(
            PermissionTypes::from_cef(PermissionTypes::GEOLOCATION.bits() | (1 << 2)),
            Err(PermissionError::Unknown)
        );
    }

    #[test]
    fn a_media_lease_allows_only_requested_bits() {
        let now = Instant::now();
        let mut book = LeaseBook::new();
        grant_media(
            &mut book,
            MediaPermissions::AUDIO.bits() | MediaPermissions::VIDEO.bits(),
            now,
        );

        let decision = book.decide(&media(MediaPermissions::VIDEO.bits()), &[context()], now);
        match decision {
            Decision::Allow(allowance) => {
                assert_eq!(allowance.scope(), Scope::Media(MediaPermissions::VIDEO));
            }
            Decision::Default(refusal) => panic!("expected an allow, got {refusal:?}"),
        }

        let both = book.decide(
            &media(MediaPermissions::AUDIO.bits() | MediaPermissions::VIDEO.bits()),
            &[context()],
            now,
        );
        assert_eq!(
            both,
            Decision::Allow(Allowance {
                scope: Scope::Media(
                    MediaPermissions::from_cef(
                        MediaPermissions::AUDIO.bits() | MediaPermissions::VIDEO.bits()
                    )
                    .unwrap()
                ),
                expires_at: now + Duration::from_secs(60),
            })
        );
    }

    #[test]
    fn a_camera_lease_does_not_allow_microphone() {
        let now = Instant::now();
        let mut book = LeaseBook::new();
        grant_media(&mut book, MediaPermissions::VIDEO.bits(), now);
        assert_eq!(
            book.decide(&media(MediaPermissions::AUDIO.bits()), &[context()], now),
            Decision::Default(Refusal::NarrowLease)
        );
    }

    #[test]
    fn media_and_prompt_scopes_do_not_cross() {
        let now = Instant::now();
        let mut book = LeaseBook::new();
        let scope = Scope::Prompt(PermissionTypes::GEOLOCATION);
        book.grant(
            &context(),
            scope,
            Authority::ExistingSite,
            now,
            Duration::from_secs(60),
        )
        .unwrap();
        assert_eq!(
            book.decide(&media(MediaPermissions::VIDEO.bits()), &[context()], now),
            Decision::Default(Refusal::NoLease)
        );
        assert_eq!(
            book.decide(
                &prompt(PermissionTypes::GEOLOCATION.bits()),
                &[context()],
                now
            ),
            Decision::Allow(Allowance {
                scope,
                expires_at: now + Duration::from_secs(60),
            })
        );
    }

    #[test]
    fn restricted_contexts_never_get_a_lease() {
        let now = Instant::now();
        let mut restricted = context();
        restricted.kind = ContextKind::Restricted;
        let mut book = LeaseBook::new();
        assert_eq!(
            book.grant(
                &restricted,
                Scope::Media(MediaPermissions::VIDEO),
                Authority::Person,
                now,
                Duration::from_secs(60),
            ),
            Err(GrantError::RestrictedContext)
        );
        assert_eq!(
            book.decide(&media(MediaPermissions::VIDEO.bits()), &[restricted], now),
            Decision::Default(Refusal::RestrictedContext)
        );
    }

    #[test]
    fn unowned_and_ambiguous_contexts_are_refused() {
        let now = Instant::now();
        let book = LeaseBook::new();
        assert_eq!(
            book.decide(&media(MediaPermissions::VIDEO.bits()), &[], now),
            Decision::Default(Refusal::UnownedContext)
        );

        let mut first = context();
        first.document = DocumentKey::new(8);
        let mut second = context();
        second.document = DocumentKey::new(9);
        assert_eq!(
            book.decide(
                &media(MediaPermissions::VIDEO.bits()),
                &[first, second],
                now
            ),
            Decision::Default(Refusal::AmbiguousContext)
        );
    }

    #[test]
    fn cross_origin_and_frame_mismatch_are_refused() {
        let now = Instant::now();
        let mut book = LeaseBook::new();
        grant_media(&mut book, MediaPermissions::VIDEO.bits(), now);

        assert_eq!(
            book.decide(
                &request(
                    "https://other.test",
                    Callback::Media(MediaPermissions::VIDEO.bits())
                ),
                &[context()],
                now
            ),
            Decision::Default(Refusal::CrossOrigin)
        );

        let mut wrong_frame = request(
            "https://example.test",
            Callback::Media(MediaPermissions::VIDEO.bits()),
        );
        wrong_frame.frame = FrameEvidence::Main {
            frame: FrameKey::new(99),
        };
        assert_eq!(
            book.decide(&wrong_frame, &[context()], now),
            Decision::Default(Refusal::FrameMismatch)
        );
    }

    // The original reproduction is T3's "a reset while a camera prompt is open
    // neither grants nor remembers" (`BrowserSession.test.ts:731-812`), moved
    // from Electron's prompt/reset state to this boundary's document and
    // generation checks.
    #[test]
    fn stale_document_and_generation_are_refused() {
        let now = Instant::now();
        let mut book = LeaseBook::new();
        grant_media(&mut book, MediaPermissions::VIDEO.bits(), now);

        let mut next_document = context();
        next_document.document = DocumentKey::new(10);
        let mut next_request = media(MediaPermissions::VIDEO.bits());
        next_request.document = DocumentKey::new(10);
        assert_eq!(
            book.decide(&next_request, &[next_document], now),
            Decision::Default(Refusal::StaleDocument)
        );

        let mut next_generation = context();
        next_generation.generation = 8;
        assert_eq!(
            book.decide(
                &media(MediaPermissions::VIDEO.bits()),
                &[next_generation],
                now
            ),
            Decision::Default(Refusal::StaleGeneration)
        );
    }

    #[test]
    fn expired_lease_is_refused() {
        let now = Instant::now();
        let mut book = LeaseBook::new();
        let scope = Scope::Media(MediaPermissions::VIDEO);
        book.grant(
            &context(),
            scope,
            Authority::Os,
            now,
            Duration::from_secs(1),
        )
        .unwrap();
        assert_eq!(
            book.decide(
                &media(MediaPermissions::VIDEO.bits()),
                &[context()],
                now + Duration::from_secs(2)
            ),
            Decision::Default(Refusal::ExpiredLease)
        );
    }

    #[test]
    fn narrow_lease_is_refused_rather_than_partially_granted() {
        let now = Instant::now();
        let mut book = LeaseBook::new();
        grant_media(&mut book, MediaPermissions::VIDEO.bits(), now);
        assert_eq!(
            book.decide(
                &media(MediaPermissions::AUDIO.bits() | MediaPermissions::VIDEO.bits()),
                &[context()],
                now
            ),
            Decision::Default(Refusal::NarrowLease)
        );
    }

    #[test]
    fn subframe_and_browser_only_requests_use_the_selected_origin() {
        let now = Instant::now();
        let mut book = LeaseBook::new();
        grant_media(&mut book, MediaPermissions::VIDEO.bits(), now);

        let mut subframe = media(MediaPermissions::VIDEO.bits());
        subframe.frame = FrameEvidence::Sub {
            frame: FrameKey::new(99),
        };
        assert!(book.decide(&subframe, &[context()], now).is_allow());

        let mut browser_only = prompt(PermissionTypes::GEOLOCATION.bits());
        browser_only.frame = FrameEvidence::BrowserOnly;
        let scope = Scope::Prompt(PermissionTypes::GEOLOCATION);
        book.grant(
            &context(),
            scope,
            Authority::Person,
            now,
            Duration::from_secs(60),
        )
        .unwrap();
        assert!(book.decide(&browser_only, &[context()], now).is_allow());
    }

    #[test]
    fn clear_page_removes_only_that_pages_leases() {
        let now = Instant::now();
        let mut book = LeaseBook::new();
        grant_media(&mut book, MediaPermissions::VIDEO.bits(), now);
        let mut other = context();
        other.page = PageKey::new(11);
        book.grant(
            &other,
            Scope::Prompt(PermissionTypes::GEOLOCATION),
            Authority::Person,
            now,
            Duration::from_secs(60),
        )
        .unwrap();
        assert_eq!(book.clear_page(page()), 1);
        assert_eq!(
            book.decide(&media(MediaPermissions::VIDEO.bits()), &[context()], now),
            Decision::Default(Refusal::NoLease)
        );
    }

    #[test]
    fn grant_lifetime_is_bounded() {
        let now = Instant::now();
        let mut book = LeaseBook::new();
        let scope = Scope::Media(MediaPermissions::VIDEO);
        assert_eq!(
            book.grant(&context(), scope, Authority::Person, now, Duration::ZERO),
            Err(GrantError::TtlZero)
        );
        assert_eq!(
            book.grant(
                &context(),
                scope,
                Authority::Person,
                now,
                MAX_LEASE_TTL + Duration::from_secs(1),
            ),
            Err(GrantError::TtlTooLong)
        );
    }

    #[test]
    fn lease_book_is_bounded() {
        let now = Instant::now();
        let mut book = LeaseBook::new();
        let scope = Scope::Media(MediaPermissions::VIDEO);
        for index in 0..MAX_LEASES {
            let mut context = context();
            context.page = PageKey::new(100 + index as u64);
            book.grant(
                &context,
                scope,
                Authority::Person,
                now,
                Duration::from_secs(60),
            )
            .unwrap();
        }
        let mut extra = context();
        extra.page = PageKey::new(999);
        assert_eq!(
            book.grant(
                &extra,
                scope,
                Authority::Person,
                now,
                Duration::from_secs(60),
            ),
            Err(GrantError::Full)
        );
    }

    #[test]
    fn signed_loopback_fake_media_sequence() {
        // The unit analogue of the signed test design in the module header:
        // a fresh page has no route; one person's exact grant covers repeated
        // requests in that document; a reload, a profile switch and a
        // cross-origin request do not inherit it.
        let now = Instant::now();
        let mut book = LeaseBook::new();
        let audio_video =
            Callback::Media(MediaPermissions::AUDIO.bits() | MediaPermissions::VIDEO.bits());
        let mut loopback = context();
        loopback.origin = Origin::parse("https://127.0.0.1:8443").unwrap();
        let loopback_request = request("https://127.0.0.1:8443", audio_video);
        assert_eq!(
            book.decide(&loopback_request, &[loopback.clone()], now),
            Decision::Default(Refusal::NoLease)
        );

        book.grant(
            &loopback,
            Scope::Media(
                MediaPermissions::from_cef(
                    MediaPermissions::AUDIO.bits() | MediaPermissions::VIDEO.bits(),
                )
                .unwrap(),
            ),
            Authority::Person,
            now,
            Duration::from_secs(60),
        )
        .unwrap();
        assert!(book
            .decide(&loopback_request, &[loopback.clone()], now)
            .is_allow());
        assert!(book
            .decide(&loopback_request, &[loopback.clone()], now)
            .is_allow());

        let mut reloaded = loopback.clone();
        reloaded.document = DocumentKey::new(12);
        let mut reloaded_request = loopback_request;
        reloaded_request.document = DocumentKey::new(12);
        assert_eq!(
            book.decide(&reloaded_request, &[reloaded], now),
            Decision::Default(Refusal::StaleDocument)
        );

        let mut other_profile = loopback.clone();
        other_profile.profile = ProfileKey::new(13);
        let mut other_profile_request = loopback_request;
        other_profile_request.profile = ProfileKey::new(13);
        assert_eq!(
            book.decide(&other_profile_request, &[other_profile], now),
            Decision::Default(Refusal::NoLease)
        );

        assert_eq!(
            book.decide(
                &request("https://other.test", audio_video),
                &[loopback],
                now
            ),
            Decision::Default(Refusal::CrossOrigin)
        );
    }
}

// SEC-04's CEF half: the exact `PermissionHandler` callbacks, one pending
// request per Browser page, and the app-owned answer path.
//
// This is deliberately only the CEF adapter. It does not draw a GPUI bar, ask
// a person, read a camera/microphone, or call an OS consent API. The GPUI
// Browser permission bar (`desktop/gpui/src/web_panels/browser_permission.rs`)
// polls `PanelPage::permission_request`, re-checks the selected tab, and calls
// `PanelPage::answer_permission` after the person's one operation. The pure
// decision and lease rules are in `browser_permission.rs`.
//
// CEF facts used here, from the pinned `cef 156.7.0+156.0.31` bindings and
// `include/cef_permission_handler.h` at e603d97d:
//
// - `OnRequestMediaAccessPermission` supplies the browser, frame, native
//   `requesting_origin`, the media bits, and a `MediaAccessCallback`. Return
//   1 and keep the callback, or 0 for CEF's default handling.
// - `OnShowPermissionPrompt` supplies the browser, prompt id, native origin,
//   permission bits, and a `PermissionPromptCallback`. It has no frame
//   argument. Return 1 to own it, 0 for the default.
// - In Alloy (the app's runtime style), returning 0 means deny for media and
//   `CEF_PERMISSION_RESULT_IGNORE` for prompts. A Browser page that this
//   adapter does not own therefore keeps exactly its old behavior.
// - `OnDismissPermissionPrompt` means CEF already dismissed the prompt; the
//   callback must not be used again.
//
// Ownership rules:
//
// - Only `Shared.browsing` pages get a pending request. Patch, Convex and
//   Preview are never routed here (PreviewClient has no permission handler at
//   all); they keep CEF's default.
// - The request captures CEF's browser id, frame evidence, native origin,
//   requested bits, the live page/document identity, and an expiry. It never
//   reads a page URL, a script message, or a caller-supplied path.
// - A page has at most one pending request. A second request while one is
//   pending returns 0; the page is not queued or stacked.
// - An answer must carry the exact request id, the selected page/document,
//   the same canonical origin, and the current generation. Stale, cross-tab,
//   cross-origin or unowned answers settle as a deny, never as an allow.
// - Media is allowed only when the person clicked Allow and every requested
//   device is `OsAuthorization::Authorized`. Camera and microphone are checked
//   separately; NotDetermined, Denied, Restricted, Unavailable and desktop
//   capture all deny. There is no synthetic success and no OS prompt here.
// - The GPUI bar performs the second selected-tab check before calling
//   `answer_permission`. This adapter then checks the same page/document and
//   the pure boundary checks profile/window/origin/permission again.
//
// The decisions are the portable T3/Orca checks preserved in
// `browser_permission.rs`: T3's per-origin/per-device reset test
// (`BrowserSession.test.ts:731-812`) and Orca's ambiguous frame-origin and
// site-memory prompt (`browser-site-permission-prompt.ts:13-32, 62-108`).
// This adapter adds no second permission catalog; it is the CEF callback
// lifetime around that one boundary.
#![allow(
    dead_code,
    reason = "the parent wires the CEF callbacks and the GPUI bar; the state is tested through those seams"
)]

use super::browser_permission::{
    Authority, BrowserKey, Callback, ContextKind, Decision, DocumentKey, FrameEvidence, FrameKey,
    LeaseBook, MediaPermissions, Origin, PageKey, PermissionTypes, ProfileKey, Request, Scope,
    SelectedContext, WindowKey,
};
use super::prompts::{DocumentId, PageId};
use super::Shared;
use cef::*;
use std::os::raw::c_int;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};

/// How long a pending native callback waits for the person. The callback is
/// settled as a deny when this passes, so a page cannot hang a permission
/// request behind a bar that was never drawn.
pub const PERMISSION_TIMEOUT: Duration = Duration::from_secs(60);

/// How long one explicit Allow may be reused in the same document. It is a
/// short permission decision, not a site setting; a reload needs a new lease.
pub const LEASE_TTL: Duration = Duration::from_secs(120);

/// One device's read-only AV authorization status. `NotDetermined` and
/// `Unavailable` are not success. `NotRequired` is only for a non-media
/// callback.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OsAuthorization {
    Authorized,
    Denied,
    Restricted,
    NotDetermined,
    Unavailable,
    NotRequired,
}

/// The app's read-only OS media authority, per requested device. Camera and
/// microphone are separate: one Authorized and one Denied never combine into
/// a grant. Desktop capture is not part of this seam and is always refused.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct OsMedia {
    pub camera: OsAuthorization,
    pub microphone: OsAuthorization,
}

impl OsMedia {
    pub const fn not_required() -> Self {
        Self {
            camera: OsAuthorization::NotRequired,
            microphone: OsAuthorization::NotRequired,
        }
    }

    pub const fn unavailable() -> Self {
        Self {
            camera: OsAuthorization::Unavailable,
            microphone: OsAuthorization::Unavailable,
        }
    }

    /// Every requested device must be Authorized. Unknown, not determined,
    /// denied, restricted, unavailable and desktop capture all fail closed.
    pub fn authorized_for(self, media: MediaPermissions) -> bool {
        let bits = media.bits();
        let camera = bits & MediaPermissions::VIDEO.bits() != 0;
        let microphone = bits & MediaPermissions::AUDIO.bits() != 0;
        let desktop = bits
            & (MediaPermissions::DESKTOP_AUDIO.bits() | MediaPermissions::DESKTOP_VIDEO.bits())
            != 0;
        if desktop || (!camera && !microphone) {
            return false;
        }
        (!camera || self.camera == OsAuthorization::Authorized)
            && (!microphone || self.microphone == OsAuthorization::Authorized)
    }

    /// Whether the person's explicit Allow may start the one OS request for
    /// every NotDetermined requested device. A Denied, Restricted, Unavailable
    /// or NotRequired requested device refuses before any prompt; an already
    /// Authorized device does not need a prompt. Desktop capture never enters
    /// this seam.
    pub fn may_request(self, media: MediaPermissions) -> bool {
        let bits = media.bits();
        let camera = bits & MediaPermissions::VIDEO.bits() != 0;
        let microphone = bits & MediaPermissions::AUDIO.bits() != 0;
        let desktop = bits
            & (MediaPermissions::DESKTOP_AUDIO.bits() | MediaPermissions::DESKTOP_VIDEO.bits())
            != 0;
        if desktop || (!camera && !microphone) {
            return false;
        }
        let mut needs = false;
        if camera {
            match self.camera {
                OsAuthorization::Authorized => {}
                OsAuthorization::NotDetermined => needs = true,
                _ => return false,
            }
        }
        if microphone {
            match self.microphone {
                OsAuthorization::Authorized => {}
                OsAuthorization::NotDetermined => needs = true,
                _ => return false,
            }
        }
        needs
    }
}

/// The person's one operation in the GPUI bar.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PermissionChoice {
    Allow,
    Block,
}

/// What the GPUI bar draws for one pending request. It carries no callback,
/// page handle, profile path or device handle.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PermissionView {
    /// The exact pending request serial.
    pub id: u64,
    /// The app-owned profile binding instance captured at the request.
    pub profile: u64,
    /// The CEF page identity the request is bound to.
    pub page: u64,
    /// The live main-frame document identity.
    pub document: u64,
    /// The page's current ownership generation. A selection, reload or
    /// profile change advances it, so an old bar or async OS answer is stale.
    pub generation: u64,
    /// The canonical origin CEF reported. The bar may show this, but the
    /// selected page's own origin is checked again at answer time.
    pub origin: String,
    /// Media bits, when this is the media callback.
    pub media: Option<MediaPermissions>,
    /// Prompt bits, when this is the generic prompt callback.
    pub prompt: Option<PermissionTypes>,
    /// The app is waiting for a system decision after the person's Allow.
    pub requesting_os: bool,
}

/// The last settlement this page observed, for a causal automation read. It
/// is a diagnostic only; it never grants and carries no callback.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PermissionDecision {
    pub id: u64,
    pub page: u64,
    pub document: u64,
    pub origin: String,
    pub reason: &'static str,
    pub granted: bool,
}

/// The app-owned half of the second selected-tab check. The GPUI bar builds
/// this from the tab record and the committed page address, never from the
/// page or CEF's origin.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SelectedPermissionContext {
    pub profile: u64,
    pub window: u64,
    pub page: u64,
    pub document: u64,
    /// Canonical `scheme://host[:port]` for the selected page's committed
    /// address. `Origin::parse` is applied again inside the page state.
    pub origin: String,
    pub generation: u64,
}

#[derive(Clone)]
enum PermissionCallback {
    Media(MediaAccessCallback),
    Prompt(PermissionPromptCallback),
    /// A synthetic callback for state tests only. It is never constructed in
    /// a non-test build; settling it is deliberately a no-op.
    #[cfg(test)]
    Test,
}

struct RequestEvidence {
    frame: FrameEvidence,
    prompt_id: Option<u64>,
    handle: PermissionCallback,
}

impl PermissionCallback {
    fn dismiss(self) {
        match self {
            Self::Media(callback) => callback.cancel(),
            Self::Prompt(callback) => callback.cont(PermissionRequestResult::DISMISS),
            #[cfg(test)]
            Self::Test => {}
        }
    }
}

#[derive(Clone)]
struct PendingPermission {
    id: u64,
    page: PageId,
    document: DocumentId,
    generation: u64,
    origin: String,
    callback: Callback,
    evidence: FrameEvidence,
    browser: u64,
    profile_instance: u64,
    prompt_id: Option<u64>,
    expires_at: Instant,
    requesting_os: bool,
    /// The token minted for the one in-flight OS request. Only that token may
    /// settle the callback after the asynchronous prompt returns.
    os_request: Option<u64>,
    handle: PermissionCallback,
}

/// One settled CEF callback. The mutex is dropped before `settle`, so CEF can
/// re-enter the page without a lock being held.
pub(crate) struct PermissionSettlement {
    callback: PermissionCallback,
    outcome: Settle,
}

enum Settle {
    AllowMedia(u32),
    AllowPrompt,
    Block,
    Dismiss,
}

impl PermissionSettlement {
    fn allow_media(callback: PermissionCallback, bits: u32) -> Self {
        Self {
            callback,
            outcome: Settle::AllowMedia(bits),
        }
    }

    fn allow_prompt(callback: PermissionCallback) -> Self {
        Self {
            callback,
            outcome: Settle::AllowPrompt,
        }
    }

    fn deny(callback: PermissionCallback) -> Self {
        Self {
            callback,
            outcome: Settle::Dismiss,
        }
    }

    fn block(callback: PermissionCallback) -> Self {
        Self {
            callback,
            outcome: Settle::Block,
        }
    }

    pub(crate) fn settle(self) {
        match (self.callback, self.outcome) {
            (PermissionCallback::Media(callback), Settle::AllowMedia(bits)) => callback.cont(bits),
            (PermissionCallback::Prompt(callback), Settle::AllowPrompt) => {
                callback.cont(PermissionRequestResult::ACCEPT);
            }
            (PermissionCallback::Prompt(callback), Settle::Block) => {
                callback.cont(PermissionRequestResult::DENY);
            }
            (callback, _) => callback.dismiss(),
        }
    }
}

/// One Browser page's pending permission and the leases granted in it. The
/// page owns this next to its CEF browser, never in a global registry.
pub(crate) struct LivePermission {
    page: PageId,
    document: DocumentId,
    profile_instance: u64,
    next: u64,
    next_os: u64,
    generation: u64,
    pending: Option<PendingPermission>,
    leases: LeaseBook,
    last: Option<PermissionDecision>,
    closed: bool,
}

impl LivePermission {
    pub(crate) fn new(page: PageId, profile_instance: u64) -> Self {
        Self {
            page,
            document: DocumentId::new(0),
            profile_instance,
            next: 1,
            next_os: 1,
            generation: 0,
            pending: None,
            leases: LeaseBook::new(),
            last: None,
            closed: false,
        }
    }

    pub(crate) fn page(&self) -> PageId {
        self.page
    }

    pub(crate) fn document(&self) -> DocumentId {
        self.document
    }

    pub(crate) fn generation(&self) -> u64 {
        self.generation
    }

    pub(crate) fn is_pending(&self) -> bool {
        self.pending.is_some()
    }

    pub(crate) fn last(&self) -> Option<&PermissionDecision> {
        self.last.as_ref()
    }

    /// The request the GPUI bar may show. An expired request returns none;
    /// the CEF task settles it as a deny.
    pub(crate) fn view(&self, now: Instant) -> Option<PermissionView> {
        let pending = self.pending.as_ref()?;
        if now >= pending.expires_at {
            return None;
        }
        let (media, prompt) = match pending.callback {
            Callback::Media(bits) => (MediaPermissions::from_cef(bits).ok(), None),
            Callback::Prompt(bits) => (None, PermissionTypes::from_cef(bits).ok()),
        };
        Some(PermissionView {
            id: pending.id,
            profile: pending.profile_instance,
            page: pending.page.get(),
            document: pending.document.get(),
            generation: pending.generation,
            origin: pending.origin.clone(),
            media,
            prompt,
            requesting_os: pending.requesting_os,
        })
    }

    pub(crate) fn start_os_request(
        &mut self,
        id: u64,
        selected: &SelectedPermissionContext,
        now: Instant,
    ) -> Option<u64> {
        if self.pending.as_ref().is_none_or(|pending| {
            pending.id != id
                || pending.requesting_os
                || now >= pending.expires_at
                || !matches!(pending.callback, Callback::Media(_))
                || !self.selected_matches(pending, selected)
        }) {
            return None;
        }
        let token = self.next_os;
        self.next_os = self.next_os.wrapping_add(1);
        let pending = self.pending.as_mut()?;
        pending.requesting_os = true;
        pending.os_request = Some(token);
        Some(token)
    }

    /// Open the media callback. False means "return 0 and leave the default".
    pub(crate) fn open_media(
        &mut self,
        browser: u64,
        origin: &str,
        bits: u32,
        callback: MediaAccessCallback,
        now: Instant,
    ) -> bool {
        if MediaPermissions::from_cef(bits).is_err() {
            return false;
        }
        self.begin(
            origin,
            Callback::Media(bits),
            browser,
            RequestEvidence {
                frame: FrameEvidence::Main { frame: MAIN_FRAME },
                prompt_id: None,
                handle: PermissionCallback::Media(callback),
            },
            now,
        )
    }

    /// Open the generic prompt callback. False means "return 0".
    pub(crate) fn open_prompt(
        &mut self,
        browser: u64,
        origin: &str,
        bits: u32,
        prompt_id: u64,
        callback: PermissionPromptCallback,
        now: Instant,
    ) -> bool {
        if PermissionTypes::from_cef(bits).is_err() {
            return false;
        }
        self.begin(
            origin,
            Callback::Prompt(bits),
            browser,
            RequestEvidence {
                frame: FrameEvidence::BrowserOnly,
                prompt_id: Some(prompt_id),
                handle: PermissionCallback::Prompt(callback),
            },
            now,
        )
    }

    fn begin(
        &mut self,
        origin: &str,
        callback: Callback,
        browser: u64,
        evidence: RequestEvidence,
        now: Instant,
    ) -> bool {
        if self.closed || self.pending.is_some() {
            return false;
        }
        if origin.len() > 2048 {
            return false;
        }
        // CEF serializes Chromium's requesting-origin GURL with a root slash.
        // Strip only that slash so paths and other URL components still fail.
        let Ok(origin) = Origin::parse(origin.strip_suffix('/').unwrap_or(origin)) else {
            return false;
        };
        let Some(expires_at) = now.checked_add(PERMISSION_TIMEOUT) else {
            return false;
        };
        let id = self.next;
        self.next = self.next.wrapping_add(1);
        self.pending = Some(PendingPermission {
            id,
            page: self.page,
            document: self.document,
            generation: self.generation,
            origin: origin.as_str().to_owned(),
            callback,
            evidence: evidence.frame,
            browser,
            profile_instance: self.profile_instance,
            prompt_id: evidence.prompt_id,
            expires_at,
            requesting_os: false,
            os_request: None,
            handle: evidence.handle,
        });
        true
    }

    /// Answer one request after the person's operation. A stale or
    /// cross-context answer is a deny, not a silent no-op that leaves the
    /// callback open.
    pub(crate) fn answer(
        &mut self,
        id: u64,
        choice: PermissionChoice,
        selected: &SelectedPermissionContext,
        os_media: OsMedia,
        now: Instant,
    ) -> Option<PermissionSettlement> {
        let (matches, expired, media_bits, requesting_os) = match self.pending.as_ref() {
            Some(pending) if pending.id == id => (
                self.selected_matches(pending, selected),
                now >= pending.expires_at,
                match pending.callback {
                    Callback::Media(bits) => Some(bits),
                    Callback::Prompt(_) => None,
                },
                pending.requesting_os,
            ),
            _ => return None,
        };
        // An Allow that is waiting on macOS must be settled only by the
        // matching `answer_os` token. Block may still cancel it.
        if choice == PermissionChoice::Allow && requesting_os {
            return None;
        }
        if expired || !matches {
            return self.take_deny("stale");
        }
        if choice == PermissionChoice::Block {
            let pending = self.pending.take()?;
            self.record(&pending, "blocked", false);
            return Some(PermissionSettlement::block(pending.handle));
        }
        if let Some(bits) = media_bits {
            let Ok(media) = MediaPermissions::from_cef(bits) else {
                return self.take_deny("os");
            };
            if !os_media.authorized_for(media) {
                return self.take_deny("os");
            }
        }
        let pending = self.pending.take()?;
        Some(self.decide(pending, selected, now))
    }

    /// Settle the in-flight OS request only when its exact token still names
    /// the pending callback. A stale async result is ignored; an expired,
    /// changed or unauthorized one is denied. The refresh of both device
    /// statuses happens in the GPUI caller immediately before this call.
    pub(crate) fn answer_os(
        &mut self,
        id: u64,
        token: u64,
        choice: PermissionChoice,
        selected: &SelectedPermissionContext,
        os_media: OsMedia,
        now: Instant,
    ) -> Option<PermissionSettlement> {
        let (expired, matches, bits) = {
            let Some(pending) = self.pending.as_ref() else {
                return None;
            };
            if pending.id != id || !pending.requesting_os || pending.os_request != Some(token) {
                return None;
            }
            (
                now >= pending.expires_at,
                self.selected_matches(pending, selected),
                match pending.callback {
                    Callback::Media(bits) => Some(bits),
                    Callback::Prompt(_) => None,
                },
            )
        };
        if expired || !matches {
            return self.take_deny("stale");
        }
        if choice != PermissionChoice::Allow {
            return self.take_deny("blocked");
        }
        let Some(bits) = bits else {
            return self.take_deny("os");
        };
        let Ok(media) = MediaPermissions::from_cef(bits) else {
            return self.take_deny("os");
        };
        if !os_media.authorized_for(media) {
            return self.take_deny("os");
        }
        let pending = self.pending.take()?;
        Some(self.decide(pending, selected, now))
    }

    /// Consume an existing media lease without a new person action. A generic
    /// CEF prompt gets a visible decision because ACCEPT can persist it.
    pub(crate) fn auto(
        &mut self,
        id: u64,
        selected: &SelectedPermissionContext,
        os_media: OsMedia,
        now: Instant,
    ) -> Option<PermissionSettlement> {
        let pending = self.pending.as_ref()?.clone();
        if pending.id != id || pending.requesting_os {
            return None;
        }
        if now >= pending.expires_at {
            return self.take_deny("timeout");
        }
        if !self.selected_matches(&pending, selected) {
            return None;
        }
        let Callback::Media(bits) = pending.callback else {
            return None;
        };
        let Ok(media) = MediaPermissions::from_cef(bits) else {
            return None;
        };
        if !os_media.authorized_for(media) {
            return None;
        }
        scope_for(pending.callback)?;
        let origin = Origin::parse(&pending.origin).ok()?;
        let context = context_for(&pending, selected, origin);
        let request = request_for(&pending, selected);
        match self.leases.decide(&request, &[context], now) {
            Decision::Allow(allowance) => {
                let real = self.pending.take()?;
                self.record(&real, "lease", true);
                Some(settlement_for(real, allowance.scope()))
            }
            Decision::Default(_) => None,
        }
    }

    fn decide(
        &mut self,
        pending: PendingPermission,
        selected: &SelectedPermissionContext,
        now: Instant,
    ) -> PermissionSettlement {
        let Some(scope) = scope_for(pending.callback) else {
            self.record(&pending, "answer", false);
            return PermissionSettlement::deny(pending.handle);
        };
        let Ok(origin) = Origin::parse(&pending.origin) else {
            self.record(&pending, "answer", false);
            return PermissionSettlement::deny(pending.handle);
        };
        let context = context_for(&pending, selected, origin);
        if self
            .leases
            .grant(&context, scope, Authority::Person, now, LEASE_TTL)
            .is_err()
        {
            self.record(&pending, "answer", false);
            return PermissionSettlement::deny(pending.handle);
        }
        let decision = {
            let request = request_for(&pending, selected);
            self.leases.decide(&request, &[context], now)
        };
        match decision {
            Decision::Allow(allowance) => {
                self.record(&pending, "answer", true);
                settlement_for(pending, allowance.scope())
            }
            Decision::Default(_) => {
                self.record(&pending, "answer", false);
                PermissionSettlement::deny(pending.handle)
            }
        }
    }

    fn selected_matches(
        &self,
        pending: &PendingPermission,
        selected: &SelectedPermissionContext,
    ) -> bool {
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
        origin.as_str() == pending.origin.as_str()
    }

    fn record(&mut self, pending: &PendingPermission, reason: &'static str, granted: bool) {
        self.last = Some(PermissionDecision {
            id: pending.id,
            page: pending.page.get(),
            document: pending.document.get(),
            origin: pending.origin.clone(),
            reason,
            granted,
        });
    }

    fn take_deny(&mut self, reason: &'static str) -> Option<PermissionSettlement> {
        let pending = self.pending.take()?;
        self.record(&pending, reason, false);
        Some(PermissionSettlement::deny(pending.handle))
    }

    /// A cross-document commit invalidates the pending request and every
    /// lease. The callback is settled as a deny before the new document can
    /// ask again.
    pub(crate) fn document_changed(&mut self) -> Option<PermissionSettlement> {
        if self.closed {
            return None;
        }
        self.document = DocumentId::new(self.document.get().wrapping_add(1));
        self.generation = self.generation.wrapping_add(1);
        self.leases.clear();
        self.take_deny("navigation")
    }

    /// The selected tab went away. Its pending request is denied and every
    /// cached lease is revoked, so returning to the tab asks again. The
    /// generation advances even with no pending request, making any already
    /// captured selected context stale.
    pub(crate) fn dismiss(&mut self) -> Option<PermissionSettlement> {
        if self.closed {
            return None;
        }
        self.generation = self.generation.wrapping_add(1);
        self.leases.clear();
        self.take_deny("selection")
    }

    /// The CEF browser is closing, while its callback is still valid. This is
    /// the last point that may settle it; `clear` is only for drop.
    pub(crate) fn page_closed(&mut self) -> Option<PermissionSettlement> {
        self.closed = true;
        self.leases.clear();
        self.take_deny("page_closed")
    }

    /// CEF dismissed the prompt itself (navigation, browser close, ...). The
    /// callback must not be used again, so this only clears it.
    pub(crate) fn dismiss_prompt(&mut self, prompt_id: u64) {
        if let Some(pending) = self.pending.take() {
            if pending.prompt_id == Some(prompt_id) {
                self.record(&pending, "dismissed", false);
            } else {
                self.pending = Some(pending);
            }
        }
    }

    pub(crate) fn expire(&mut self, now: Instant) -> Option<PermissionSettlement> {
        if self
            .pending
            .as_ref()
            .is_some_and(|pending| now >= pending.expires_at)
        {
            self.take_deny("timeout")
        } else {
            None
        }
    }

    /// The page is going away; do not call a CEF callback that CEF may have
    /// already released. `on_before_close`/`on_dismiss` handle the valid path.
    pub(crate) fn clear(&mut self) {
        self.closed = true;
        self.pending = None;
        self.leases.clear();
    }
}

fn scope_for(callback: Callback) -> Option<Scope> {
    match callback {
        Callback::Media(bits) => MediaPermissions::from_cef(bits).ok().map(Scope::Media),
        Callback::Prompt(bits) => PermissionTypes::from_cef(bits).ok().map(Scope::Prompt),
    }
}

// The pure policy's frame key represents the main frame already verified
// against CEF's exact string identifier by the callback. It is scoped to
// a single page and committed document, never an ID from the renderer.
const MAIN_FRAME: FrameKey = FrameKey::new(1);

fn context_for(
    pending: &PendingPermission,
    selected: &SelectedPermissionContext,
    origin: Origin,
) -> SelectedContext {
    SelectedContext {
        profile: ProfileKey::new(selected.profile),
        window: WindowKey::new(selected.window),
        page: PageKey::new(pending.page.get()),
        document: DocumentKey::new(pending.document.get()),
        browser: BrowserKey::new(pending.browser),
        main_frame: MAIN_FRAME,
        origin,
        kind: ContextKind::Browser,
        generation: pending.generation,
    }
}

fn request_for<'a>(
    pending: &'a PendingPermission,
    selected: &SelectedPermissionContext,
) -> Request<'a> {
    Request {
        profile: ProfileKey::new(selected.profile),
        window: WindowKey::new(selected.window),
        page: PageKey::new(pending.page.get()),
        document: DocumentKey::new(pending.document.get()),
        browser: BrowserKey::new(pending.browser),
        frame: pending.evidence,
        origin: &pending.origin,
        callback: pending.callback,
    }
}

fn settlement_for(pending: PendingPermission, scope: Scope) -> PermissionSettlement {
    match scope.media() {
        Some(media) => PermissionSettlement::allow_media(pending.handle, media.bits()),
        None => PermissionSettlement::allow_prompt(pending.handle),
    }
}

/// The CEF handler constructor. `PanelClient` adds this only for the page
/// kinds that already use the panel client; the handler itself refuses every
/// non-Browser page before it stores a callback.
pub(crate) fn handler(shared: Arc<Shared>) -> PermissionHandler {
    PanelPermissions::new(shared)
}

wrap_permission_handler! {
    struct PanelPermissions {
        shared: Arc<Shared>,
    }

    impl PermissionHandler {
        fn on_request_media_access_permission(
            &self,
            browser: Option<&mut Browser>,
            frame: Option<&mut Frame>,
            requesting_origin: Option<&CefString>,
            requested_permissions: u32,
            callback: Option<&mut MediaAccessCallback>,
        ) -> c_int {
            if !self.shared.browsing || self.shared.gone.load(Ordering::Acquire) {
                return 0;
            }
            let (Some(browser), Some(frame), Some(origin), Some(callback)) =
                (browser, frame, requesting_origin, callback)
            else {
                return 0;
            };
            let Some(main_frame) = browser.main_frame() else {
                return 0;
            };
            let main_id = CefString::from(&main_frame.identifier()).to_string();
            let frame_id = CefString::from(&frame.identifier()).to_string();
            if main_id.is_empty() || frame.is_main() != 1 || frame_id != main_id {
                return 0;
            }
            let origin = origin.to_string();
            let opened = self.shared.permission.lock().ok().is_some_and(|mut state| {
                state.as_mut().is_some_and(|state| {
                    state.open_media(
                        browser.identifier() as u64,
                        &origin,
                        requested_permissions,
                        (*callback).clone(),
                        Instant::now(),
                    )
                })
            });
            if opened {
                self.shared.send(super::Event::Changed);
                schedule_expire(&self.shared);
                1
            } else {
                0
            }
        }

        fn on_show_permission_prompt(
            &self,
            browser: Option<&mut Browser>,
            prompt_id: u64,
            requesting_origin: Option<&CefString>,
            requested_permissions: u32,
            callback: Option<&mut PermissionPromptCallback>,
        ) -> c_int {
            #[cfg(feature = "automation")]
            self.shared.permission_prompt_seen.store(true, Ordering::Release);
            if !self.shared.browsing || self.shared.gone.load(Ordering::Acquire) {
                return 0;
            }
            let (Some(browser), Some(origin), Some(callback)) =
                (browser, requesting_origin, callback)
            else {
                return 0;
            };
            if browser
                .main_frame()
                .is_none_or(|frame| CefString::from(&frame.identifier()).to_string().is_empty())
            {
                return 0;
            }
            let origin = origin.to_string();
            let opened = self.shared.permission.lock().ok().is_some_and(|mut state| {
                state.as_mut().is_some_and(|state| {
                    state.open_prompt(
                        browser.identifier() as u64,
                        &origin,
                        requested_permissions,
                        prompt_id,
                        (*callback).clone(),
                        Instant::now(),
                    )
                })
            });
            if opened {
                self.shared.send(super::Event::Changed);
                schedule_expire(&self.shared);
                1
            } else {
                0
            }
        }

        fn on_dismiss_permission_prompt(
            &self,
            _browser: Option<&mut Browser>,
            prompt_id: u64,
            _result: PermissionRequestResult,
        ) {
            if let Ok(mut state) = self.shared.permission.lock() {
                if let Some(state) = state.as_mut() {
                    state.dismiss_prompt(prompt_id);
                }
            }
            self.shared.send(super::Event::Changed);
        }
    }
}

fn schedule_expire(shared: &Arc<Shared>) {
    let mut timer = ExpireBrowserPermission::new(Arc::downgrade(shared));
    post_delayed_task(ThreadId::UI, Some(&mut timer), 1000);
}

wrap_task! {
    struct ExpireBrowserPermission {
        shared: Weak<Shared>,
    }

    impl Task {
        fn execute(&self) {
            let Some(shared) = self.shared.upgrade() else {
                return;
            };
            let settled = shared
                .permission
                .lock()
                .ok()
                .and_then(|mut state| state.as_mut()?.expire(Instant::now()));
            if let Some(settled) = settled {
                settled.settle();
                shared.send(super::Event::Changed);
            }
            let keep = shared
                .permission
                .lock()
                .ok()
                .is_some_and(|state| state.as_ref().is_some_and(LivePermission::is_pending));
            if keep {
                let mut timer = ExpireBrowserPermission::new(self.shared.clone());
                post_delayed_task(ThreadId::UI, Some(&mut timer), 1000);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn selected(state: &LivePermission) -> SelectedPermissionContext {
        SelectedPermissionContext {
            profile: state.profile_instance,
            window: 3,
            page: state.page.get(),
            document: state.document.get(),
            origin: "https://example.test".to_owned(),
            generation: state.generation(),
        }
    }

    fn selected_context(state: &LivePermission) -> SelectedContext {
        SelectedContext {
            profile: ProfileKey::new(state.profile_instance),
            window: WindowKey::new(3),
            page: PageKey::new(state.page.get()),
            document: DocumentKey::new(state.document.get()),
            browser: BrowserKey::new(1),
            main_frame: MAIN_FRAME,
            origin: Origin::parse("https://example.test").expect("origin"),
            kind: ContextKind::Browser,
            generation: state.generation(),
        }
    }

    fn media_pending(state: &LivePermission, now: Instant) -> PendingPermission {
        PendingPermission {
            id: 1,
            page: state.page,
            document: state.document,
            generation: state.generation,
            origin: "https://example.test".to_owned(),
            callback: Callback::Media(MediaPermissions::VIDEO.bits()),
            evidence: FrameEvidence::Main { frame: MAIN_FRAME },
            browser: 1,
            profile_instance: state.profile_instance,
            prompt_id: None,
            expires_at: now + PERMISSION_TIMEOUT,
            requesting_os: false,
            os_request: None,
            handle: PermissionCallback::Test,
        }
    }

    fn authorized_media() -> OsMedia {
        OsMedia {
            camera: OsAuthorization::Authorized,
            microphone: OsAuthorization::NotRequired,
        }
    }

    #[test]
    fn a_new_permission_after_reselection_uses_the_current_generation() {
        let now = Instant::now();
        let mut state = LivePermission::new(PageId::new(7), 11);
        let before = selected(&state);
        assert!(state.dismiss().is_none());
        let current = selected(&state);
        assert_eq!(current.document, before.document);
        assert_ne!(current.generation, before.generation);
        assert!(state.begin(
            "https://example.test/",
            Callback::Prompt(PermissionTypes::NOTIFICATIONS.bits()),
            1,
            RequestEvidence {
                frame: FrameEvidence::BrowserOnly,
                prompt_id: Some(7),
                handle: PermissionCallback::Test,
            },
            now,
        ));
        let pending = state.pending.as_ref().expect("the new request");
        assert!(!state.selected_matches(pending, &before));
        assert!(state.selected_matches(pending, &current));
        let id = pending.id;
        assert!(state
            .answer(
                id,
                PermissionChoice::Allow,
                &current,
                OsMedia::not_required(),
                now,
            )
            .is_some());
    }

    #[test]
    fn root_slash_normalization_still_refuses_paths() {
        let now = Instant::now();
        for origin in ["https://example.test/path/", "https://example.test//"] {
            let mut state = LivePermission::new(PageId::new(8), 11);
            assert!(!state.begin(
                origin,
                Callback::Prompt(PermissionTypes::NOTIFICATIONS.bits()),
                1,
                RequestEvidence {
                    frame: FrameEvidence::BrowserOnly,
                    prompt_id: Some(8),
                    handle: PermissionCallback::Test,
                },
                now,
            ));
            assert!(state.pending.is_none());
        }
    }

    #[test]
    fn an_os_answer_only_settles_its_exact_pending_token() {
        let now = Instant::now();
        let mut state = LivePermission::new(PageId::new(7), 11);
        state.pending = Some(media_pending(&state, now));
        let selected = selected(&state);
        let token = state
            .start_os_request(1, &selected, now)
            .expect("one OS request");
        // The direct answer path cannot grant while the OS prompt is open.
        assert!(state
            .answer(
                1,
                PermissionChoice::Allow,
                &selected,
                authorized_media(),
                now
            )
            .is_none());
        assert!(state.pending.is_some());
        // Another async completion cannot settle this callback.
        assert!(state
            .answer_os(
                1,
                token + 1,
                PermissionChoice::Allow,
                &selected,
                authorized_media(),
                now
            )
            .is_none());
        assert!(state.pending.is_some());
        // The exact token can, and only once.
        let settled = state
            .answer_os(
                1,
                token,
                PermissionChoice::Allow,
                &selected,
                authorized_media(),
                now,
            )
            .expect("the exact token settles");
        drop(settled);
        assert!(state.pending.is_none());
        assert!(state
            .answer(
                1,
                PermissionChoice::Block,
                &selected,
                OsMedia::not_required(),
                now
            )
            .is_none());
    }

    #[test]
    fn a_stale_async_answer_cannot_settle_after_selection_moves() {
        let now = Instant::now();
        let mut state = LivePermission::new(PageId::new(7), 11);
        state.pending = Some(media_pending(&state, now));
        let selected = selected(&state);
        let token = state
            .start_os_request(1, &selected, now)
            .expect("one OS request");
        let denied = state
            .dismiss()
            .expect("selection settles the pending request");
        drop(denied);
        assert!(state.pending.is_none());
        assert!(state
            .answer_os(
                1,
                token,
                PermissionChoice::Allow,
                &selected,
                authorized_media(),
                now
            )
            .is_none());
    }

    #[test]
    fn switching_away_revokes_every_lease_and_advances_generation() {
        let now = Instant::now();
        let mut state = LivePermission::new(PageId::new(7), 11);
        let before = state.generation();
        state
            .leases
            .grant(
                &selected_context(&state),
                Scope::Media(MediaPermissions::VIDEO),
                Authority::Person,
                now,
                LEASE_TTL,
            )
            .expect("lease");
        assert_eq!(state.leases.len(), 1);
        assert!(state.dismiss().is_none());
        assert_ne!(state.generation(), before);
        assert_eq!(state.leases.len(), 0);
        // Returning to the same tab now presents a different generation.
        assert_ne!(selected(&state).generation, before);
    }

    #[test]
    fn a_document_commit_revokes_every_lease_and_advances_generation() {
        let now = Instant::now();
        let mut state = LivePermission::new(PageId::new(7), 11);
        let before_document = state.document();
        let before_generation = state.generation();
        state
            .leases
            .grant(
                &selected_context(&state),
                Scope::Prompt(PermissionTypes::GEOLOCATION),
                Authority::Person,
                now,
                LEASE_TTL,
            )
            .expect("lease");
        assert_eq!(state.leases.len(), 1);
        assert!(state.document_changed().is_none());
        assert_ne!(state.document(), before_document);
        assert_ne!(state.generation(), before_generation);
        assert_eq!(state.leases.len(), 0);
    }
}

// SEC-02's CEF half: one `RequestHandler::GetAuthCredentials` callback per
// Browser page, bound to the page, live top-level document identity and
// profile.
//
// CEF 156 facts used here, from the pinned `cef 156.7.0+156.0.31` bindings
// (`src/bindings/aarch64_apple_darwin.rs:26904-26921, 27136-27200`) and
// `libcef/browser/net_service/login_delegate.cc` at `e603d97d`:
//
// - `auth_credentials(browser, origin_url, is_proxy, host, port, realm,
//   scheme, callback)` runs on the IO thread and must return 1 to own the
//   request. `AuthCallback::cont(username, password)` or `cancel()` may be
//   called in the handler or later. The exact signature is the cef 156
//   binding at `src/bindings/aarch64_apple_darwin.rs:26904-26921`; the
//   C-header doc at `cef-dll-sys-156.7.0+156.0.31` line 29179 repeats the
//   IO-thread rule.
// - `AuthCallbackImpl` captures the UI-bound sequenced task runner; a
//   `Continue`/`Cancel` called from another thread is posted back to it. The
//   app may therefore settle the callback from its main thread.
// - The callback has no frame, request, method or body. `origin_url` is the
//   native request URL; `is_proxy` marks a proxy challenger; `host` and
//   `port` are the challenger; `realm` is page text and is never stored; and
//   `scheme` is the authentication scheme (`basic`, `digest`, ...).
//
// What this adapter does:
//
// - only a `Kind::Browser` page (`Shared.browsing`) is eligible; Patch,
//   Convex and Preview keep their existing policy and return 0 here;
// - a hidden, closed or background page is cancelled at once, so no bar and
//   no native window can appear for it;
// - a proxy, an invalid URL, a foreign host/port, an unsupported scheme, an
//   insecure production origin, a page with no web address or a mismatch
//   between the main frame and the page address is cancelled at once;
// - production accepts HTTPS only. The exact loopback HTTP fixture exists
//   only with the `automation` feature and the launcher's fixture environment;
// - a valid same-origin challenge is held in `LiveAuth` for at most
//   the 60-second timeout, then cancelled;
// - no realm, URL path, page text or credential is copied into the state.
//
// This is not the credential store: the values live only in the GPUI input
// entities and in the one callback. The state carries a redacted view for the
// selected-tab bar.
use super::browser_auth::{AuthHandle, Challenge, Evidence, LiveAuth, OpenOutcome, Transport};
use super::prompts::PageId;
use super::Shared;
use cef::*;
use std::os::raw::c_int;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Weak};
use std::time::Instant;
use threadbear_core::browser_data::Origin;

#[derive(Clone)]
pub(crate) struct CefAuth(AuthCallback);

impl AuthHandle for CefAuth {
    fn accept(self, username: &str, password: &str) {
        let username = CefString::from(username);
        let password = CefString::from(password);
        self.0.cont(Some(&username), Some(&password));
    }

    fn cancel(self) {
        self.0.cancel();
    }
}

/// One Browser page's CEF authentication state.
pub(crate) type Live = LiveAuth<CefAuth>;

pub(crate) fn new(page: PageId, profile_instance: u64) -> Live {
    LiveAuth::new(page, profile_instance)
}

/// Whether this process is the scripted signed-CEF fixture launcher. It is a
/// compile/automation-only gate: the name and synthetic values come from the
/// launcher's environment, and no production build has this function's true
/// branch.
#[cfg(feature = "automation")]
pub(crate) fn fixture_mode() -> bool {
    std::env::var("THREADBEAR_AUTH_FIXTURE").as_deref() == Ok("1")
        && std::env::var_os("THREADBEAR_AUTH_FIXTURE_TOKEN").is_some_and(|v| !v.is_empty())
        && std::env::var_os("THREADBEAR_AUTH_FIXTURE_ORIGIN").is_some_and(|v| !v.is_empty())
        && std::env::var_os("THREADBEAR_AUTH_FIXTURE_USER").is_some_and(|v| !v.is_empty())
        && std::env::var_os("THREADBEAR_AUTH_FIXTURE_PASSWORD").is_some_and(|v| !v.is_empty())
}

/// The launcher's synthetic fixture identity. Only the scripted build fills
/// it, and only when the launcher set every value. It is never logged and
/// never used by a product Browser operation.
pub struct FixtureIdentity {
    #[cfg(feature = "automation")]
    pub token: String,
    pub origin: String,
    #[cfg(feature = "automation")]
    pub user: String,
    #[cfg(feature = "automation")]
    pub password: String,
}

#[cfg(feature = "automation")]
pub fn fixture_identity() -> Option<FixtureIdentity> {
    if !fixture_mode() {
        return None;
    }
    Some(FixtureIdentity {
        token: std::env::var("THREADBEAR_AUTH_FIXTURE_TOKEN").ok()?,
        origin: std::env::var("THREADBEAR_AUTH_FIXTURE_ORIGIN").ok()?,
        user: std::env::var("THREADBEAR_AUTH_FIXTURE_USER").ok()?,
        password: std::env::var("THREADBEAR_AUTH_FIXTURE_PASSWORD").ok()?,
    })
}

#[cfg(not(feature = "automation"))]
pub fn fixture_identity() -> Option<FixtureIdentity> {
    None
}

/// The origin information CEF provides for one authentication challenge.
pub(crate) struct ChallengeFields<'a> {
    pub origin_url: Option<&'a CefString>,
    pub is_proxy: c_int,
    pub host: Option<&'a CefString>,
    pub port: c_int,
    pub scheme: Option<&'a CefString>,
}

/// The `RequestHandler::auth_credentials` body. It runs on CEF's IO thread
/// and touches only the page's mutexes/atomics. A held callback is settled
/// later from the app's UI thread; CEF's `AuthCallbackImpl` posts a
/// continuation from another thread back to its UI-bound task runner. It
/// returns 1 for every Browser callback this page owns, including a refusal
/// that was cancelled at once, so CEF cannot fall through to a native login
/// prompt.
pub(crate) fn handle(
    shared: &Arc<Shared>,
    browser: Option<&mut Browser>,
    fields: ChallengeFields<'_>,
    callback: Option<&mut AuthCallback>,
) -> c_int {
    if !shared.browsing {
        return 0;
    }
    let Some(callback) = callback else {
        return 0;
    };
    // A background page must never hold a challenge: no bar is drawn for it,
    // and its callback would otherwise wait for a person who cannot see it.
    if shared.gone.load(Ordering::Acquire) || shared.hidden.load(Ordering::Acquire) {
        callback.cancel();
        return 1;
    }
    let (Some(browser), Some(origin_url), Some(host)) = (browser, fields.origin_url, fields.host)
    else {
        callback.cancel();
        return 1;
    };
    let origin_url = origin_url.to_string();
    let host = host.to_string();
    let scheme = fields.scheme.map(|scheme| scheme.to_string());
    let challenge = Challenge {
        origin_url: &origin_url,
        is_proxy: fields.is_proxy != 0,
        host: &host,
        port: fields.port,
        scheme: scheme.as_deref(),
    };

    let address = shared
        .address
        .lock()
        .map(|address| address.clone())
        .unwrap_or_default();
    let main_origin = browser.main_frame().and_then(|frame| {
        let url = CefString::from(&frame.url()).to_string();
        Origin::from_url(&url).ok()
    });
    let handle = CefAuth((*callback).clone());
    let mut refused = None;
    let opened = if address.is_empty() {
        false
    } else {
        match (Origin::from_url(&address), main_origin) {
            (Ok(page_origin), Some(main_origin)) if page_origin == main_origin => {
                let document = shared
                    .auth
                    .lock()
                    .ok()
                    .and_then(|state| state.as_ref().map(|state| state.document()));
                let Some(document) = document else {
                    callback.cancel();
                    return 1;
                };
                let evidence = Evidence::TopDocument {
                    document,
                    origin: main_origin,
                };
                if let Ok(mut state) = shared.auth.lock() {
                    if let Some(state) = state.as_mut() {
                        let fixture = fixture_identity();
                        let transport = match fixture.as_ref() {
                            Some(fixture) => Transport::LocalFixture {
                                origin: fixture.origin.as_str(),
                            },
                            None => Transport::HttpsOnly,
                        };
                        match state.open(&challenge, evidence, transport, handle, Instant::now()) {
                            OpenOutcome::Opened => true,
                            OpenOutcome::Refused(returned) => {
                                refused = Some(returned);
                                false
                            }
                        }
                    } else {
                        false
                    }
                } else {
                    false
                }
            }
            _ => false,
        }
    };
    if opened {
        shared.send(super::Event::Changed);
        schedule_expire(shared);
        1
    } else {
        if let Some(returned) = refused {
            returned.cancel();
        } else {
            callback.cancel();
        }
        1
    }
}

fn schedule_expire(shared: &Arc<Shared>) {
    let mut timer = ExpireBrowserAuth::new(Arc::downgrade(shared));
    post_delayed_task(ThreadId::UI, Some(&mut timer), 1000);
}

wrap_task! {
    struct ExpireBrowserAuth {
        shared: Weak<Shared>,
    }

    impl Task {
        fn execute(&self) {
            let Some(shared) = self.shared.upgrade() else {
                return;
            };
            let settled = shared
                .auth
                .lock()
                .ok()
                .and_then(|mut state| state.as_mut()?.expire(Instant::now()));
            if let Some(settled) = settled {
                settled.settle();
                shared.send(super::Event::Changed);
            }
            let keep = shared
                .auth
                .lock()
                .ok()
                .is_some_and(|state| state.as_ref().is_some_and(|state| state.is_pending()));
            if keep {
                let mut timer = ExpireBrowserAuth::new(self.shared.clone());
                post_delayed_task(ThreadId::UI, Some(&mut timer), 1000);
            }
        }
    }
}

// `PanelPage` exposes only the pure state's redacted view.
pub(crate) use super::browser_auth::{AuthDecision, AuthView};

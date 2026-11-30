// SEC-02's one-operation Browser sign-in bar.
//
// This is the GPUI side of `desktop/web/src/mac/panel/browser_auth_cef.rs`.
// It reuses the Browser panel bar pattern (`browser_permission::offer_bar`):
// a bar above the page, drawn only for the selected Browser tab, with the
// app's ordinary controls. It does not open a native window, move focus to
// the page, read the page, or expose a Runner/Browser tool.
//
// The two ownership stages are deliberate:
//
// 1. CEF's `GetAuthCredentials` callback supplied only the native origin,
//    challenger host/port and authentication scheme. `PanelPage::auth_request`
//    exposes only those redacted facts plus the page/document/profile.
// 2. At the person's click this module re-reads the selected tab and the exact
//    page/document/origin/generation, then calls `PanelPage::answer_auth`.
//    The page state and the pure `browser_auth` boundary check them again.
//
// The username and password live only in these two GPUI input entities. The
// password field is masked, is never auto-focused, and is cleared as soon as
// the click is handled. Production credentials require HTTPS; only the
// automation-only local fixture can use HTTP. There is no agent operation
// that can fill the fields, and the bar does not claim to know the requesting
// frame: CEF cannot distinguish a same-origin child or subresource.
#![cfg(target_os = "macos")]

use crate::highlights::palette;
use crate::push_button::PushButton;
use crate::style::{self, px};
use gpui_kit::component::input::{Input, InputContentType, InputState};
use gpui_kit::component::{h_flex, v_flex, Sizable as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use std::rc::Rc;
use threadbear_core::tr;
use threadbear_web::{AuthAnswer, AuthView, SelectedAuthContext};

/// What the bar should do for the request in front of it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Bar {
    /// Not this selected tab, or a different profile's page.
    None,
    /// This request cannot be answered. Settle it as a cancel.
    Deny,
    /// Show the bar for this exact request.
    Consent,
}

/// The pure routing decision, kept free of GPUI so negative fixtures need no
/// window, CEF, profile or credential.
pub(crate) fn route(request: &AuthView, selected: &SelectedAuthContext, selected_tab: bool) -> Bar {
    if !selected_tab || request.profile != selected.profile {
        return Bar::None;
    }
    if request.page != selected.page
        || request.document != selected.document
        || request.origin != selected.origin
    {
        return Bar::Deny;
    }
    Bar::Consent
}

/// The bar's one plain title. It says a sign-in is asked for, not what any
/// page-supplied realm says.
pub(crate) fn title() -> &'static str {
    tr!("This page asks you to sign in.")
}

/// The two fields for one request. `request` is the serial the fields were
/// made for; a replaced request gets fresh fields and no old value.
#[derive(Clone)]
pub(crate) struct Form {
    pub(crate) request: u64,
    pub(crate) document: u64,
    pub(crate) username: Entity<InputState>,
    pub(crate) password: Entity<InputState>,
}

/// The existing Browser panel bar, drawn above the page only while it is the
/// selected tab. A stale request is settled as a cancel rather than left open.
pub(crate) fn offer_bar(
    thread: &str,
    tab: &str,
    page: &Rc<threadbear_web::PanelPage>,
    window: &mut Window,
    cx: &mut App,
) -> Option<AnyElement> {
    let key = super::browser_key(thread, tab);
    let Some(request) = page.auth_request() else {
        forget_form(&key, cx);
        return None;
    };
    if page.hidden() {
        return None;
    }
    let selected_tab = super::browser_selected(thread, cx).as_deref() == Some(tab);
    let window_key = window.window_handle().window_id().as_u64();
    let Some(selected) = selected_context(page.as_ref(), window_key) else {
        return None;
    };
    match route(&request, &selected, selected_tab) {
        Bar::None => {
            forget_form(&key, cx);
            None
        }
        Bar::Deny => {
            // A top-level 401 leaves the page loading while the address and
            // the challenge origin settle. Keep the callback for a later
            // matching frame rather than cancelling it on that transient
            // mismatch; a request that never matches expires as a cancel.
            if !page.loading() {
                page.dismiss_auth();
            }
            forget_form(&key, cx);
            notify(cx);
            None
        }
        Bar::Consent => {
            let form = form(&key, &request, window, cx)?;
            Some(render_bar(thread, tab, &request, form, window_key, cx))
        }
    }
}

fn form(key: &str, request: &AuthView, window: &mut Window, cx: &mut App) -> Option<Form> {
    let panels = super::panels(cx)?;
    if let Some(existing) = panels.read(cx).auth_forms.get(key) {
        if existing.request == request.id && existing.document == request.document {
            return Some(existing.clone());
        }
    }
    let username = cx.new(|cx| InputState::new(window, cx).placeholder(tr!("Username")));
    let password = cx.new(|cx| {
        let mut state = InputState::new(window, cx).placeholder(tr!("Password"));
        state.set_masked(true, window, cx);
        state
    });
    let made = Form {
        request: request.id,
        document: request.document,
        username,
        password,
    };
    panels.update(cx, |panels, _| {
        panels.auth_forms.insert(key.to_owned(), made.clone());
    });
    Some(made)
}

fn render_bar(
    thread: &str,
    tab: &str,
    request: &AuthView,
    form: Form,
    window_key: u64,
    cx: &mut App,
) -> AnyElement {
    let p = palette(cx);
    let id = request.id;
    let detail = format!("{}  {}", request.origin, request.scheme);
    let sign_thread = thread.to_owned();
    let sign_tab = tab.to_owned();
    let sign_user = form.username.clone();
    let sign_pass = form.password.clone();
    let cancel_thread = thread.to_owned();
    let cancel_tab = tab.to_owned();
    h_flex()
        .id("browser-auth-offer")
        .flex_none()
        .flex_wrap()
        .items_center()
        .gap(px(8.))
        .px(px(8.))
        .py(px(5.))
        .rounded(px(6.))
        .border_1()
        .border_color(p.card_border)
        .bg(p.card)
        .child(
            v_flex()
                .w_full()
                .gap(px(2.))
                .child(
                    div()
                        .text_size(px(style::size::LABEL))
                        .text_color(p.fg)
                        .child(title()),
                )
                .child(
                    div()
                        .text_size(px(style::size::LABEL))
                        .text_color(p.secondary)
                        .child(detail),
                ),
        )
        .child(
            crate::highlights::tipped_as(
                div().id("browser-auth-username").w(px(150.)),
                tr!("Username"),
                Role::GenericContainer,
            )
            .child(
                Input::new(&form.username)
                    .small()
                    .role(Role::TextInput)
                    .aria_label(tr!("Username")),
            ),
        )
        .child(
            crate::highlights::tipped_as(
                div().id("browser-auth-password").w(px(150.)),
                tr!("Password"),
                Role::GenericContainer,
            )
            .child(
                Input::new(&form.password)
                    .small()
                    .content_type(InputContentType::Password)
                    .role(Role::PasswordInput)
                    .aria_label(tr!("Password")),
            ),
        )
        .child(
            PushButton::new(
                "browser-auth-sign-in",
                tr!("Sign in"),
                tr!("Sign in to this page"),
            )
            .small()
            .render(cx, move |_, window, cx| {
                sign_in(
                    &sign_thread,
                    &sign_tab,
                    id,
                    &sign_user,
                    &sign_pass,
                    window_key,
                    window,
                    cx,
                );
            }),
        )
        .child(
            PushButton::new(
                "browser-auth-cancel",
                tr!("Cancel"),
                tr!("Cancel this sign-in"),
            )
            .small()
            .render(cx, move |_, _, cx| {
                cancel(&cancel_thread, &cancel_tab, id, window_key, cx);
            }),
        )
        .into_any_element()
}

fn sign_in(
    thread: &str,
    tab: &str,
    id: u64,
    username: &Entity<InputState>,
    password: &Entity<InputState>,
    window_key: u64,
    window: &mut Window,
    cx: &mut App,
) {
    let key = super::browser_key(thread, tab);
    let Some(page) = super::browser_tab_page(thread, tab, cx) else {
        forget_form(&key, cx);
        return;
    };
    if page.hidden() || super::browser_selected(thread, cx).as_deref() != Some(tab) {
        forget_form(&key, cx);
        return;
    }
    let Some(request) = page.auth_request() else {
        forget_form(&key, cx);
        return;
    };
    if request.id != id {
        forget_form(&key, cx);
        return;
    }
    let user = username.read(cx).value().trim().to_owned();
    let pass = password.read(cx).value().to_string();
    if user.is_empty() || pass.is_empty() {
        return;
    }
    let Some(selected) = selected_context(page.as_ref(), window_key) else {
        clear_fields(username, password, window, cx);
        return;
    };
    let answered = page.answer_auth(id, AuthAnswer::accept(user, pass), &selected);
    clear_fields(username, password, window, cx);
    if answered {
        forget_form(&key, cx);
    }
    notify(cx);
}

fn cancel(thread: &str, tab: &str, id: u64, window_key: u64, cx: &mut App) {
    let key = super::browser_key(thread, tab);
    let Some(page) = super::browser_tab_page(thread, tab, cx) else {
        forget_form(&key, cx);
        return;
    };
    if page.hidden() || super::browser_selected(thread, cx).as_deref() != Some(tab) {
        forget_form(&key, cx);
        return;
    }
    let Some(request) = page.auth_request() else {
        forget_form(&key, cx);
        return;
    };
    if request.id != id {
        forget_form(&key, cx);
        return;
    }
    let Some(selected) = selected_context(page.as_ref(), window_key) else {
        return;
    };
    let _ = page.answer_auth(id, AuthAnswer::Cancel, &selected);
    forget_form(&key, cx);
    notify(cx);
}

fn clear_fields(
    username: &Entity<InputState>,
    password: &Entity<InputState>,
    window: &mut Window,
    cx: &mut App,
) {
    username.update(cx, |state, cx| state.set_value("", window, cx));
    password.update(cx, |state, cx| state.set_value("", window, cx));
}

fn forget_form(key: &str, cx: &mut App) {
    if let Some(panels) = super::panels(cx) {
        panels.update(cx, |panels, cx| {
            if panels.auth_forms.remove(key).is_some() {
                cx.notify();
            }
        });
    }
}

fn notify(cx: &mut App) {
    if let Some(panels) = super::panels(cx) {
        panels.update(cx, |_, cx| cx.notify());
    }
}

pub(crate) fn selected_context(
    page: &threadbear_web::PanelPage,
    window: u64,
) -> Option<SelectedAuthContext> {
    // A top-level 401 leaves the page loading while Chromium waits for this
    // callback, so loading is not a reason to hide the bar. The address is
    // still checked against the challenge origin and the page state checks
    // the document again at the answer.
    let address = page.address();
    if address.is_empty() {
        return None;
    }
    let site = threadbear_web::site(&address)?;
    let origin = threadbear_web::Origin::parse(&site)
        .ok()?
        .as_str()
        .to_owned();
    Some(SelectedAuthContext {
        profile: page
            .profile_lease()
            .map_or(0, |lease| lease.instance().get()),
        window,
        page: page.auth_page_id()?,
        document: page.auth_document_id()?,
        origin,
        generation: page.auth_generation()?,
    })
}

#[cfg(test)]
mod tests {
    use super::{route, Bar};
    use threadbear_web::{AuthView, SelectedAuthContext};

    fn request(page: u64, document: u64, origin: &str) -> AuthView {
        AuthView {
            id: 1,
            profile: 7,
            page,
            document,
            origin: origin.to_owned(),
            scheme: "basic",
        }
    }

    fn selected(page: u64, document: u64, origin: &str) -> SelectedAuthContext {
        SelectedAuthContext {
            profile: 7,
            window: 3,
            page,
            document,
            origin: origin.to_owned(),
            generation: 0,
        }
    }

    #[test]
    fn the_bar_is_only_for_the_selected_exact_page() {
        let view = request(11, 4, "http://127.0.0.1:43119");
        assert_eq!(
            route(&view, &selected(11, 4, "http://127.0.0.1:43119"), false),
            Bar::None
        );
        assert_eq!(
            route(&view, &selected(12, 4, "http://127.0.0.1:43119"), true),
            Bar::Deny
        );
        assert_eq!(
            route(&view, &selected(11, 5, "http://127.0.0.1:43119"), true),
            Bar::Deny
        );
        assert_eq!(
            route(&view, &selected(11, 4, "https://127.0.0.1:43119"), true),
            Bar::Deny
        );
        assert_eq!(
            route(&view, &selected(11, 4, "http://127.0.0.1:43119"), true),
            Bar::Consent
        );
    }
}

// SEC-04's one-operation Browser permission bar.
//
// This is the GPUI side of the adapter in
// `desktop/web/src/mac/panel/browser_permission_cef.rs`. It reuses the
// existing Browser decision host pattern (`browser_file::offer_bar`): a bar
// above the page, drawn only for the selected Browser tab, with the app's
// ordinary `PushButton` controls. The bar does not read a page URL, call
// `getUserMedia`, or touch a camera/microphone. It reads the existing AV
// authorization status, and after the person's explicit Allow it may start
// one OS request for a NotDetermined requested device.
//
// The two ownership stages are deliberate:
//
// 1. The CEF callback captured the native origin, browser, frame and the live
//    page/document. `PanelPage::permission_request` exposes only that pending
//    request.
// 2. At the person's click this module re-reads the selected tab and the exact
//    page/document/origin, then calls `PanelPage::answer_permission`. The page
//    state and the pure `browser_permission` boundary check the same things
//    again.
//
// A request whose tab was handed off, whose document committed, whose origin
// differs, or whose profile/window is not this selected tab is never shown as
// an Allow. A media request grants only when every requested device is
// Authorized. A NotDetermined device can ask once after the explicit Allow;
// Denied, Restricted, Unavailable and desktop capture never become success.
// A signed fixture may inject OsMedia statuses directly to `route` and
// `PanelPage::answer_permission`, with no device and no OS prompt.
//
// The decision itself is the T3/Orca-derived pure boundary in
// `desktop/web/src/mac/panel/browser_permission.rs`; this module only routes
// the selected tab's one operation and draws the existing Browser bar.
#![cfg(target_os = "macos")]

use crate::highlights::palette;
use crate::push_button::PushButton;
use crate::style::{self, px};
use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::prelude::*;
use gpui_kit::*;
use std::rc::Rc;
use threadbear_core::tr;
use threadbear_web::{
    MediaPermissions, OsAuthorization, OsMedia, PermissionChoice, PermissionTypes, PermissionView,
    SelectedPermissionContext,
};

/// What the bar should do for the request in front of it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Bar {
    /// Not this selected tab, or a different profile's page.
    None,
    /// This request cannot be allowed. Dismiss it as a deny.
    Deny,
    /// Show the bar; `allow` says whether the one operation can be Allow.
    Consent { allow: bool },
}

/// The pure routing decision, kept free of GPUI so the negative fixtures do
/// not need a window, CEF, a profile directory or a device.
pub(crate) fn route(
    request: &PermissionView,
    selected: &SelectedPermissionContext,
    selected_tab: bool,
    os_media: OsMedia,
) -> Bar {
    if !selected_tab || request.profile != selected.profile {
        return Bar::None;
    }
    if request.page != selected.page
        || request.document != selected.document
        || request.origin != selected.origin
    {
        return Bar::Deny;
    }
    if let Some(media) = request.media {
        if !(os_media.authorized_for(media) || os_media.may_request(media)) {
            return Bar::Consent { allow: false };
        }
    }
    Bar::Consent { allow: true }
}

/// The existing Browser panel bar, drawn above the page. `None` leaves the
/// page unchanged; a denied request is dismissed here so its CEF callback is
/// settled rather than left open.
pub(crate) fn offer_bar(
    thread: &str,
    tab: &str,
    page: &Rc<threadbear_web::PanelPage>,
    window: &mut Window,
    cx: &mut App,
) -> Option<AnyElement> {
    let request = page.permission_request()?;
    let selected_tab = super::browser_selected(thread, cx).as_deref() == Some(tab);
    let window_key = window.window_handle().window_id().as_u64();
    let selected = selected_context(page.as_ref(), window_key)?;
    let os_media = os_media_for(&request);
    let needs_request = request
        .media
        .is_some_and(|media| os_media.may_request(media));
    match route(&request, &selected, selected_tab, os_media) {
        Bar::None => None,
        Bar::Deny => {
            page.dismiss_permission();
            if let Some(panels) = super::panels(cx) {
                panels.update(cx, |_, cx| cx.notify());
            }
            None
        }
        Bar::Consent { allow } => {
            if page.auto_permission(request.id, &selected, os_media) {
                if let Some(panels) = super::panels(cx) {
                    panels.update(cx, |_, cx| cx.notify());
                }
                return None;
            }
            Some(render_bar(
                thread,
                tab,
                &request,
                allow,
                needs_request,
                window_key,
                cx,
            ))
        }
    }
}

fn render_bar(
    thread: &str,
    tab: &str,
    request: &PermissionView,
    allow: bool,
    needs_request: bool,
    window_key: u64,
    cx: &mut App,
) -> AnyElement {
    let p = palette(cx);
    let id = request.id;
    let title = SharedString::from(title(request));
    let detail: SharedString = match request.media {
        Some(media) if !allow => {
            let desktop = media.bits()
                & (MediaPermissions::DESKTOP_AUDIO.bits() | MediaPermissions::DESKTOP_VIDEO.bits())
                != 0;
            let note = if desktop {
                tr!("Screen sharing isn't available to this app.")
            } else {
                tr!("Camera and microphone access isn't granted to this app.")
            };
            format!("{} {note}", request.origin).into()
        }
        Some(_) if request.requesting_os => format!(
            "{} {}",
            request.origin,
            tr!("Waiting for macOS permission.")
        )
        .into(),
        Some(_) if needs_request => format!(
            "{} {}",
            request.origin,
            tr!("macOS will ask for access when you choose Allow.")
        )
        .into(),
        None if request.prompt.is_some() => format!(
            "{} {}",
            request.origin,
            tr!("This Browser profile remembers your choice for this site.")
        )
        .into(),
        _ => request.origin.clone().into(),
    };
    let (allow_label, allow_tip, block_label, block_tip) = if request.prompt.is_some() {
        (
            tr!("Allow for this site"),
            tr!("Remember permission for this site in this Browser profile"),
            tr!("Block for this site"),
            tr!("Remember to block this site in this Browser profile"),
        )
    } else {
        (
            tr!("Allow"),
            tr!("Allow this page to use the requested permission"),
            tr!("Block"),
            tr!("Block this page's permission request"),
        )
    };
    let allow_thread = thread.to_owned();
    let allow_tab = tab.to_owned();
    let block_thread = thread.to_owned();
    let block_tab = tab.to_owned();
    let mut bar = h_flex()
        .id("browser-permission-offer")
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
                        .child(title),
                )
                .child(
                    div()
                        .text_size(px(style::size::LABEL))
                        .text_color(p.secondary)
                        .child(detail),
                ),
        );
    if allow {
        bar = bar.child(
            PushButton::new("browser-permission-allow", allow_label, allow_tip)
                .small()
                .disabled(request.requesting_os)
                .render(cx, move |_, _, cx| {
                    answer(
                        &allow_thread,
                        &allow_tab,
                        id,
                        PermissionChoice::Allow,
                        window_key,
                        cx,
                    );
                }),
        );
    }
    bar.child(
        PushButton::new("browser-permission-block", block_label, block_tip)
            .small()
            .render(cx, move |_, _, cx| {
                answer(
                    &block_thread,
                    &block_tab,
                    id,
                    PermissionChoice::Block,
                    window_key,
                    cx,
                );
            }),
    )
    .into_any_element()
}

pub(crate) fn title(request: &PermissionView) -> String {
    if let Some(media) = request.media {
        let video = media.bits() & MediaPermissions::VIDEO.bits() != 0;
        let audio = media.bits() & MediaPermissions::AUDIO.bits() != 0;
        let desktop = media.bits()
            & (MediaPermissions::DESKTOP_AUDIO.bits() | MediaPermissions::DESKTOP_VIDEO.bits())
            != 0;
        if desktop {
            return tr!("This page asks to share your screen.").to_owned();
        }
        return match (video, audio) {
            (true, true) => tr!("This page asks to use your camera and microphone."),
            (true, false) => tr!("This page asks to use your camera."),
            (false, true) => tr!("This page asks to use your microphone."),
            (false, false) => tr!("This page asks for a media permission."),
        }
        .to_owned();
    }
    if let Some(prompt) = request.prompt {
        // The prompt is one Allow for the whole bitset. Enumerate every bit
        // this boundary can grant; a generic "permission" label would hide a
        // second grant behind the first.
        let mut asks = Vec::new();
        if prompt.bits() & PermissionTypes::GEOLOCATION.bits() != 0 {
            asks.push(tr!("This page asks to know your location."));
        }
        if prompt.bits() & PermissionTypes::CLIPBOARD.bits() != 0 {
            asks.push(tr!("This page asks to read your clipboard."));
        }
        if prompt.bits() & PermissionTypes::NOTIFICATIONS.bits() != 0 {
            asks.push(tr!("This page asks to send notifications."));
        }
        if prompt.bits() & PermissionTypes::IDLE_DETECTION.bits() != 0 {
            asks.push(tr!("This page asks to use your idle state."));
        }
        if prompt.bits() & PermissionTypes::WINDOW_MANAGEMENT.bits() != 0 {
            asks.push(tr!("This page asks to manage windows."));
        }
        if prompt.bits() & PermissionTypes::LOCAL_NETWORK.bits() != 0 {
            asks.push(tr!("This page asks to use the local network."));
        }
        if prompt.bits() & PermissionTypes::LOOPBACK_NETWORK.bits() != 0 {
            asks.push(tr!("This page asks to use the loopback network."));
        }
        if !asks.is_empty() {
            return asks.join(" ");
        }
    }
    tr!("This page asks for permission.").to_owned()
}

fn answer(
    thread: &str,
    tab: &str,
    id: u64,
    choice: PermissionChoice,
    window_key: u64,
    cx: &mut App,
) {
    let Some(page) = super::browser_tab_page(thread, tab, cx) else {
        return;
    };
    if page.hidden() || super::browser_selected(thread, cx).as_deref() != Some(tab) {
        return;
    }
    let Some(request) = page.permission_request() else {
        return;
    };
    if request.id != id || (choice == PermissionChoice::Allow && request.requesting_os) {
        return;
    }
    let Some(selected) = selected_context(page.as_ref(), window_key) else {
        return;
    };
    // Re-read the read-only OS status at the click, not the value that drew
    // the bar: a device revoked since the frame must deny.
    let os_media = os_media_for(&request);
    if choice == PermissionChoice::Block {
        answer_now(thread, tab, id, choice, window_key, os_media, cx);
        return;
    }
    let Some(media) = request.media else {
        answer_now(thread, tab, id, choice, window_key, os_media, cx);
        return;
    };
    if !os_media.may_request(media) {
        answer_now(thread, tab, id, choice, window_key, os_media, cx);
        return;
    }
    let Some(token) = page.start_permission_os_request(id, &selected) else {
        return;
    };
    if let Some(panels) = super::panels(cx) {
        panels.update(cx, |_, cx| cx.notify());
    }
    let thread = thread.to_owned();
    let tab = tab.to_owned();
    cx.spawn(async move |cx| {
        // The initial read is only for deciding which prompt to open. Every
        // value used by the final answer is re-read after the asynchronous
        // prompts, for both devices, so one stale status cannot ride along.
        let mut os_media = os_media;
        if media.bits() & MediaPermissions::VIDEO.bits() != 0
            && os_media.camera == OsAuthorization::NotDetermined
        {
            let _ = super::browser_permission_os::request(true).await;
            let Some(current) = still_current(&thread, &tab, id, window_key, cx) else {
                return;
            };
            os_media = os_media_for(&current);
            if os_media.camera != OsAuthorization::Authorized {
                cx.update(|cx| answer_os_now(&thread, &tab, id, token, window_key, cx));
                return;
            }
        }
        if media.bits() & MediaPermissions::AUDIO.bits() != 0
            && os_media.microphone == OsAuthorization::NotDetermined
        {
            let _ = super::browser_permission_os::request(false).await;
            let Some(current) = still_current(&thread, &tab, id, window_key, cx) else {
                return;
            };
            os_media = os_media_for(&current);
            if os_media.microphone != OsAuthorization::Authorized {
                cx.update(|cx| answer_os_now(&thread, &tab, id, token, window_key, cx));
                return;
            }
        }
        // Refresh both devices once more at the exact answer. The token can
        // settle only this pending callback, and the page checks the selected
        // thread/tab/page/document/profile/origin/generation again.
        cx.update(|cx| answer_os_now(&thread, &tab, id, token, window_key, cx));
    })
    .detach();
}

fn still_current(
    thread: &str,
    tab: &str,
    id: u64,
    window_key: u64,
    cx: &mut AsyncApp,
) -> Option<PermissionView> {
    cx.update(|cx| {
        if super::browser_selected(thread, cx).as_deref() != Some(tab) {
            return None;
        }
        let page = super::browser_tab_page(thread, tab, cx)?;
        if page.hidden() {
            return None;
        }
        let request = page.permission_request()?;
        if request.id != id || !request.requesting_os {
            return None;
        }
        let selected = selected_context(page.as_ref(), window_key)?;
        if selected.profile != request.profile
            || selected.page != request.page
            || selected.document != request.document
            || selected.origin != request.origin
            || selected.generation != request.generation
        {
            return None;
        }
        Some(request)
    })
}

fn answer_now(
    thread: &str,
    tab: &str,
    id: u64,
    choice: PermissionChoice,
    window_key: u64,
    _os_media: OsMedia,
    cx: &mut App,
) {
    let Some(page) = super::browser_tab_page(thread, tab, cx) else {
        return;
    };
    if page.hidden() || super::browser_selected(thread, cx).as_deref() != Some(tab) {
        return;
    }
    let Some(request) = page.permission_request() else {
        return;
    };
    if request.id != id {
        return;
    }
    let Some(selected) = selected_context(page.as_ref(), window_key) else {
        return;
    };
    // Allow always uses a fresh read of both devices. Block ignores the
    // values, so a stale status cannot turn a deny into a grant here.
    let os_media = if choice == PermissionChoice::Allow {
        os_media_for(&request)
    } else {
        OsMedia::not_required()
    };
    let _ = page.answer_permission(id, choice, &selected, os_media);
    if let Some(panels) = super::panels(cx) {
        panels.update(cx, |_, cx| cx.notify());
    }
}

fn answer_os_now(thread: &str, tab: &str, id: u64, token: u64, window_key: u64, cx: &mut App) {
    let Some(page) = super::browser_tab_page(thread, tab, cx) else {
        return;
    };
    if page.hidden() || super::browser_selected(thread, cx).as_deref() != Some(tab) {
        return;
    }
    let Some(request) = page.permission_request() else {
        return;
    };
    if request.id != id || !request.requesting_os {
        return;
    }
    let Some(selected) = selected_context(page.as_ref(), window_key) else {
        return;
    };
    let os_media = os_media_for(&request);
    let _ = page.answer_permission_os(id, token, PermissionChoice::Allow, &selected, os_media);
    if let Some(panels) = super::panels(cx) {
        panels.update(cx, |_, cx| cx.notify());
    }
}

pub(crate) fn selected_context(
    page: &threadbear_web::PanelPage,
    window: u64,
) -> Option<SelectedPermissionContext> {
    if page.loading() {
        return None;
    }
    let address = page.address();
    if address.is_empty() {
        return None;
    }
    let site = threadbear_web::site(&address)?;
    let origin = threadbear_web::Origin::parse(&site)
        .ok()?
        .as_str()
        .to_owned();
    Some(SelectedPermissionContext {
        profile: page
            .profile_lease()
            .map_or(0, |lease| lease.instance().get()),
        window,
        page: page.permission_page_id()?,
        document: page.permission_document_id()?,
        origin,
        generation: page.permission_generation()?,
    })
}

fn os_media_for(request: &PermissionView) -> OsMedia {
    // Read-only status through the existing objc2 runtime. This never asks
    // macOS for access; a NotDetermined or unavailable device is not success.
    super::browser_permission_os::status_for(request)
}

#[cfg(test)]
mod tests {
    use super::{route, title, Bar};
    use threadbear_web::{
        MediaPermissions, OsAuthorization, OsMedia, PermissionTypes, PermissionView,
        SelectedPermissionContext,
    };

    fn request(page: u64, document: u64, origin: &str, media: bool) -> PermissionView {
        PermissionView {
            id: 1,
            profile: 7,
            page,
            document,
            generation: document,
            origin: origin.to_owned(),
            media: media.then_some(MediaPermissions::VIDEO),
            prompt: (!media).then_some(PermissionTypes::GEOLOCATION),
            requesting_os: false,
        }
    }

    fn authorized() -> OsMedia {
        OsMedia {
            camera: OsAuthorization::Authorized,
            microphone: OsAuthorization::Authorized,
        }
    }

    fn selected(page: u64, document: u64, origin: &str) -> SelectedPermissionContext {
        SelectedPermissionContext {
            profile: 7,
            window: 3,
            page,
            document,
            origin: origin.to_owned(),
            generation: document,
        }
    }

    #[test]
    fn handoff_hides_the_bar() {
        assert_eq!(
            route(
                &request(1, 2, "https://example.test", true),
                &selected(1, 2, "https://example.test"),
                false,
                authorized()
            ),
            Bar::None
        );
    }

    #[test]
    fn another_profile_is_not_ours() {
        let mut request = request(1, 2, "https://example.test", true);
        request.profile = 8;
        assert_eq!(
            route(
                &request,
                &selected(1, 2, "https://example.test"),
                true,
                authorized()
            ),
            Bar::None
        );
    }

    #[test]
    fn navigation_or_another_page_is_denied() {
        assert_eq!(
            route(
                &request(1, 3, "https://example.test", false),
                &selected(1, 2, "https://example.test"),
                true,
                OsMedia::not_required()
            ),
            Bar::Deny
        );
        assert_eq!(
            route(
                &request(9, 2, "https://example.test", false),
                &selected(1, 2, "https://example.test"),
                true,
                OsMedia::not_required()
            ),
            Bar::Deny
        );
    }

    #[test]
    fn another_origin_is_denied() {
        assert_eq!(
            route(
                &request(1, 2, "https://other.test", false),
                &selected(1, 2, "https://example.test"),
                true,
                OsMedia::not_required()
            ),
            Bar::Deny
        );
    }

    #[test]
    fn every_prompt_bit_is_named_by_the_one_allow_label() {
        let bits = PermissionTypes::CLIPBOARD.bits()
            | PermissionTypes::GEOLOCATION.bits()
            | PermissionTypes::IDLE_DETECTION.bits()
            | PermissionTypes::NOTIFICATIONS.bits()
            | PermissionTypes::WINDOW_MANAGEMENT.bits()
            | PermissionTypes::LOCAL_NETWORK.bits()
            | PermissionTypes::LOOPBACK_NETWORK.bits();
        let mut request = request(1, 2, "https://example.test", false);
        request.prompt = PermissionTypes::from_cef(bits).ok();
        let label = title(&request);
        for expected in [
            "know your location",
            "read your clipboard",
            "send notifications",
            "idle state",
            "manage windows",
            "local network",
            "loopback network",
        ] {
            assert!(
                label.contains(expected),
                "label omitted {expected}: {label}"
            );
        }
        assert!(
            !label.contains("asks for permission."),
            "generic label leaked"
        );
    }

    #[test]
    fn one_prompt_bit_is_not_reduced_to_a_generic_label() {
        for (permission, expected) in [
            (PermissionTypes::IDLE_DETECTION, "idle state"),
            (PermissionTypes::WINDOW_MANAGEMENT, "manage windows"),
            (PermissionTypes::LOCAL_NETWORK, "local network"),
            (PermissionTypes::LOOPBACK_NETWORK, "loopback network"),
        ] {
            let mut request = request(1, 2, "https://example.test", false);
            request.prompt = PermissionTypes::from_cef(permission.bits()).ok();
            let label = title(&request);
            assert!(
                label.contains(expected),
                "label omitted {expected}: {label}"
            );
            assert!(
                !label.contains("asks for permission."),
                "generic label leaked"
            );
        }
    }

    #[test]
    fn simulated_os_denial_never_allows_media() {
        assert_eq!(
            route(
                &request(1, 2, "https://example.test", true),
                &selected(1, 2, "https://example.test"),
                true,
                OsMedia {
                    camera: OsAuthorization::Denied,
                    microphone: OsAuthorization::NotRequired
                }
            ),
            Bar::Consent { allow: false }
        );
        assert_eq!(
            route(
                &request(1, 2, "https://example.test", true),
                &selected(1, 2, "https://example.test"),
                true,
                OsMedia {
                    camera: OsAuthorization::Unavailable,
                    microphone: OsAuthorization::NotRequired
                }
            ),
            Bar::Consent { allow: false }
        );
    }

    #[test]
    fn not_determined_asks_only_after_this_consent() {
        assert_eq!(
            route(
                &request(1, 2, "https://example.test", true),
                &selected(1, 2, "https://example.test"),
                true,
                OsMedia {
                    camera: OsAuthorization::NotDetermined,
                    microphone: OsAuthorization::NotRequired
                }
            ),
            Bar::Consent { allow: true }
        );
        assert!(OsMedia {
            camera: OsAuthorization::NotDetermined,
            microphone: OsAuthorization::Authorized,
        }
        .may_request(MediaPermissions::from_cef(MediaPermissions::VIDEO.bits()).unwrap()));
        assert!(!OsMedia {
            camera: OsAuthorization::Denied,
            microphone: OsAuthorization::NotDetermined,
        }
        .may_request(
            MediaPermissions::from_cef(
                MediaPermissions::AUDIO.bits() | MediaPermissions::VIDEO.bits()
            )
            .unwrap()
        ));
    }

    #[test]
    fn simulated_os_grant_allows_media_consent() {
        assert_eq!(
            route(
                &request(1, 2, "https://example.test", true),
                &selected(1, 2, "https://example.test"),
                true,
                authorized()
            ),
            Bar::Consent { allow: true }
        );
        assert_eq!(
            route(
                &request(1, 2, "https://example.test", false),
                &selected(1, 2, "https://example.test"),
                true,
                OsMedia::not_required()
            ),
            Bar::Consent { allow: true }
        );
    }

    #[test]
    fn mixed_devices_and_unknown_status_never_combine() {
        let both = MediaPermissions::from_cef(
            MediaPermissions::AUDIO.bits() | MediaPermissions::VIDEO.bits(),
        )
        .unwrap();
        assert!(!OsMedia {
            camera: OsAuthorization::Authorized,
            microphone: OsAuthorization::Denied,
        }
        .authorized_for(both));
        assert!(!OsMedia {
            camera: OsAuthorization::Authorized,
            microphone: OsAuthorization::NotDetermined,
        }
        .authorized_for(both));
        assert!(!OsMedia {
            camera: OsAuthorization::Unavailable,
            microphone: OsAuthorization::Authorized,
        }
        .authorized_for(both));
        assert!(authorized().authorized_for(both));
    }

    #[test]
    fn desktop_capture_is_not_this_seam() {
        let desktop = MediaPermissions::from_cef(
            MediaPermissions::DESKTOP_AUDIO.bits() | MediaPermissions::DESKTOP_VIDEO.bits(),
        )
        .unwrap();
        assert!(!authorized().authorized_for(desktop));
    }
}

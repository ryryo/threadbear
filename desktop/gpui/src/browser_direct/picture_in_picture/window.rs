// The image-only GPUI window for a picture-in-picture still.
//
// It is a floating panel of its own, not the live CEF view moved or reparented
// into a window. It has no focusable controls and is opened with `focus:
// false`: a new still never takes selection, focus or input from the Browser
// pane. The image bytes go through the app's existing picture budget
// (`fit_picture::bytes_source`), so an old still's pixels are released like
// any other picture's when a new one replaces it.
//
// T3 Code's `openPictureInPicture` at
// c2fcbd79523e0731a6d0ed354c3ec1e36713bb88
// (`apps/desktop/src/preview/Manager.ts`) creates a separate image window,
// always-on-top and floating, shows it inactive, and closes it with the
// session. GPUI's `WindowKind::Floating` is that separate window; `focus:
// false` is its "show inactive" equivalent.
// Copyright (c) 2026 T3 Tools Inc. (MIT; docs/third-party/t3-code-MIT.txt).

use super::Frame;
use gpui_kit::prelude::*;
use gpui_kit::*;
use std::sync::Arc;

pub(super) struct PictureInPictureView {
    image: Option<Arc<Image>>,
    title: String,
    aspect: Option<f32>,
}

impl PictureInPictureView {
    /// Replace the still and say whether the aspect changed enough to resize.
    fn set_frame(&mut self, frame: &Frame, cx: &mut Context<Self>) -> bool {
        let aspect = frame.width as f32 / frame.height as f32;
        let changed = self
            .aspect
            .is_none_or(|previous| (previous - aspect).abs() > super::PIP_ASPECT_EPSILON);
        self.aspect = Some(aspect);
        self.image = Some(Arc::new(Image::from_bytes(
            ImageFormat::Jpeg,
            frame.jpeg.clone(),
        )));
        cx.notify();
        changed
    }
}

impl Render for PictureInPictureView {
    fn render(&mut self, _window: &mut Window, _cx: &mut Context<Self>) -> impl IntoElement {
        let image = self.image.clone();
        let title = self.title.clone();
        let mut body = div()
            .size_full()
            .bg(rgb(0x111111))
            .flex()
            .items_center()
            .justify_center();
        body = match image {
            Some(image) => body.child(
                img(crate::fit_picture::bytes_source(image))
                    .size_full()
                    .object_fit(ObjectFit::Contain),
            ),
            None => body.child(
                div()
                    .px(px(10.))
                    .text_size(px(13.))
                    .text_color(rgb(0xdddddd))
                    .child(title),
            ),
        };
        body
    }
}

/// One image-only window for one controller session. It is shown without
/// focus; the caller owns the returned view so frames can be replaced.
pub(super) fn open(
    title: String,
    first: Option<&Frame>,
    cx: &mut App,
) -> Result<(AnyWindowHandle, Entity<PictureInPictureView>), ()> {
    let image =
        first.map(|frame| Arc::new(Image::from_bytes(ImageFormat::Jpeg, frame.jpeg.clone())));
    let window_title: SharedString = title.clone().into();
    let view_title = title;
    let options = WindowOptions {
        window_bounds: Some(WindowBounds::Windowed(Bounds {
            origin: point(px(80.), px(80.)),
            size: size(px(super::PIP_INITIAL_WIDTH), px(super::PIP_INITIAL_HEIGHT)),
        })),
        titlebar: Some(TitlebarOptions {
            title: Some(window_title),
            appears_transparent: false,
            traffic_light_position: None,
        }),
        focus: false,
        // A kept-behind automation app must not put a floating window over
        // the person's work. The signed fixture samples without a window.
        show: !crate::scripted::unseen(),
        kind: WindowKind::Floating,
        is_resizable: true,
        is_minimizable: false,
        window_min_size: Some(size(px(super::PIP_MIN_WIDTH), px(super::PIP_MIN_HEIGHT))),
        window_background: WindowBackgroundAppearance::Opaque,
        app_id: Some("threadbear".into()),
        ..Default::default()
    };
    gpui_kit::open_window(options, cx, move |_window, cx| {
        cx.new(|_| PictureInPictureView {
            image,
            title: view_title,
            aspect: None,
        })
    })
    .map_err(|_| ())
}

pub(super) fn is_open<C: AppContext>(handle: AnyWindowHandle, cx: &mut C) -> bool {
    handle.update(cx, |_, _, _| ()).is_ok()
}

pub(super) fn is_visible<C: AppContext>(handle: AnyWindowHandle, cx: &mut C) -> bool {
    handle
        .update(cx, |_, window, _| window.is_visible())
        .unwrap_or(false)
}

pub(super) fn show_frame<C: AppContext>(
    handle: AnyWindowHandle,
    view: &Entity<PictureInPictureView>,
    frame: &Frame,
    cx: &mut C,
) {
    let resize = view.update(cx, |view, cx| view.set_frame(frame, cx));
    if !resize || frame.width == 0 || frame.height == 0 {
        return;
    }
    let aspect = frame.width as f32 / frame.height as f32;
    let _ = handle.update(cx, |_, window, _| {
        let current = window.viewport_size();
        let current = (f32::from(current.width), f32::from(current.height));
        let (width, height) = super::fit_content_size(current, aspect);
        window.resize(size(px(width), px(height)));
    });
}

pub(super) fn close<C: AppContext>(handle: AnyWindowHandle, cx: &mut C) {
    let _ = handle.update(cx, |_, window, _| window.remove_window());
}

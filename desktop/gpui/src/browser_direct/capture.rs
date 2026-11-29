// Capture geometry for the embedded browser.
//
// The CEF side owns the only capture engine. This module only decides which
// CSS-pixel rectangle may be requested and how a large page is split into
// bounded tiles, so an invalid or out-of-view request is denied before it can
// become a misleading image.
//
// Adapted from T3 Code's ServerBrowserPage.ts at
// 46c0db9b2753a4b3501c039be16ff0bac8d86000 (viewport capture, CSS metrics and
// the rule that a reported image size is read back rather than assumed), and
// from Orca's cdp-capture-scale.ts and cdp-full-page-screenshot.ts at
// 1d0435cbba5ac4665fe71b2db2e3486fb2920005 (CSS/device pixel separation and
// bounded full-page tiles).
// Copyright (c) 2026 T3 Tools Inc. (MIT; docs/third-party/t3-code-MIT.txt).
// Copyright (c) 2026 Lovecast Inc. (MIT; docs/third-party/orca-MIT.txt).
//
// Coordinates here are CSS pixels. They are not backing-store pixels:
// Page.captureScreenshot applies the page's device scale (and any emulated
// scale) after receiving a clip. Multiplying by devicePixelRatio before that
// call, or using clip.scale to imitate a DPR, changes the requested region and
// can mirror backdrop-filter content. T3's captureViewport deliberately never
// passes a clip scale; Orca notes the same.

/// Validate a viewport-relative CSS-pixel crop.
///
/// `viewport` is the visible capture area in CSS pixels, normally
/// `(innerWidth, innerHeight)`; `cssVisualViewport.clientWidth/clientHeight`
/// excludes a scrollbar. `requested` is `(x, y, width, height)` from the
/// viewport's top-left, also CSS pixels.
/// `None` means "the whole viewport" and returns exactly `(0, 0, width,
/// height)`. A non-finite or non-positive viewport, or a requested rectangle
/// that is non-finite, non-positive, has a negative origin, or is not fully
/// inside the viewport, is `None`. A valid rectangle is returned unchanged,
/// never clamped: a clamped image would claim to show a region it does not.
pub(super) fn capture_clip(
    viewport: (f64, f64),
    requested: Option<(f64, f64, f64, f64)>,
) -> Option<(f64, f64, f64, f64)> {
    let (viewport_width, viewport_height) = viewport;
    if !viewport_width.is_finite()
        || !viewport_height.is_finite()
        || viewport_width <= 0.0
        || viewport_height <= 0.0
    {
        return None;
    }
    let Some((x, y, width, height)) = requested else {
        return Some((0.0, 0.0, viewport_width, viewport_height));
    };
    if ![x, y, width, height].iter().all(|value| value.is_finite()) {
        return None;
    }
    if x < 0.0 || y < 0.0 || width <= 0.0 || height <= 0.0 {
        return None;
    }
    if width > viewport_width
        || height > viewport_height
        || x > viewport_width
        || y > viewport_height
        || !ends_inside(x, width, viewport_width)
        || !ends_inside(y, height, viewport_height)
    {
        return None;
    }
    Some((x, y, width, height))
}

/// Convert a validated viewport-relative CSS-pixel clip to the document
/// coordinates `Page.captureScreenshot` uses for a `clip`.
///
/// `scroll` is the layout viewport's document offset in CSS pixels at the same
/// instant as the viewport measurement (`window.scrollX`/`scrollY` when there
/// is no pinch offset). A viewport crop is `clip.x + scrollX`,
/// `clip.y + scrollY`; the width and height stay CSS pixels. Do not apply the
/// device pixel ratio here and do not add scroll to full-page tile spans:
/// those already start at the document origin.
///
/// For a page with a visual-viewport offset (pinch zoom), use the layout
/// viewport's document offset (`cssLayoutViewport.pageX/pageY`) rather than
/// `window.scrollX` alone; the layout viewport is what
/// `innerWidth`/`innerHeight` describe. A negative resulting document origin
/// is denied instead of asking Chromium for a clip outside the document.
pub(super) fn document_clip(
    clip: (f64, f64, f64, f64),
    scroll: (f64, f64),
) -> Option<(f64, f64, f64, f64)> {
    let (x, y, width, height) = clip;
    let (scroll_x, scroll_y) = scroll;
    if ![x, y, width, height, scroll_x, scroll_y]
        .iter()
        .all(|value| value.is_finite())
        || x < 0.0
        || y < 0.0
        || width <= 0.0
        || height <= 0.0
    {
        return None;
    }
    let document_x = x + scroll_x;
    let document_y = y + scroll_y;
    if !document_x.is_finite() || !document_y.is_finite() || document_x < 0.0 || document_y < 0.0 {
        return None;
    }
    Some((document_x, document_y, width, height))
}

fn ends_inside(start: f64, length: f64, limit: f64) -> bool {
    let end = start + length;
    let slack = f64::EPSILON * limit.abs().max(1.0) * 4.0;
    end.is_finite() && end <= limit + slack
}

#[cfg(test)]
mod tests {
    use super::*;

    fn close(left: f64, right: f64) -> bool {
        (left - right).abs() <= 1e-9
    }

    fn assert_close(left: f64, right: f64) {
        assert!(close(left, right), "expected {right}, got {left}");
    }

    #[test]
    fn no_clip_is_the_exact_full_viewport() {
        assert_eq!(
            capture_clip((1280.0, 800.0), None),
            Some((0.0, 0.0, 1280.0, 800.0))
        );
        assert_eq!(
            capture_clip((1280.5, 800.25), None),
            Some((0.0, 0.0, 1280.5, 800.25))
        );
    }

    #[test]
    fn a_valid_crop_is_returned_unchanged() {
        let requested = (10.25, 20.5, 300.75, 200.25);
        assert_eq!(
            capture_clip((1280.0, 800.0), Some(requested)),
            Some(requested)
        );
        assert_eq!(
            capture_clip((100.0, 50.0), Some((0.0, 0.0, 100.0, 50.0))),
            Some((0.0, 0.0, 100.0, 50.0))
        );
    }

    #[test]
    fn fractional_edges_that_touch_are_allowed() {
        // 0.1 + 0.2 is 0.30000000000000004 in binary floating point.
        assert_eq!(
            capture_clip((0.3, 0.3), Some((0.1, 0.1, 0.2, 0.2))),
            Some((0.1, 0.1, 0.2, 0.2))
        );
        assert_eq!(
            capture_clip((1.0, 1.0), Some((0.1, 0.1, 0.9, 0.9))),
            Some((0.1, 0.1, 0.9, 0.9))
        );
    }

    #[test]
    fn zero_and_negative_sizes_are_denied() {
        for requested in [
            (0.0, 0.0, 0.0, 10.0),
            (0.0, 0.0, 10.0, 0.0),
            (0.0, 0.0, -1.0, 10.0),
            (0.0, 0.0, 10.0, -1.0),
        ] {
            assert_eq!(capture_clip((100.0, 100.0), Some(requested)), None);
        }
    }

    #[test]
    fn negative_origins_are_denied() {
        assert_eq!(
            capture_clip((100.0, 100.0), Some((-0.1, 0.0, 10.0, 10.0))),
            None
        );
        assert_eq!(
            capture_clip((100.0, 100.0), Some((0.0, -0.1, 10.0, 10.0))),
            None
        );
    }

    #[test]
    fn a_rect_that_does_not_fit_is_denied_not_clamped() {
        for requested in [
            (90.0, 0.0, 20.0, 10.0), // width past the right edge
            (0.0, 90.0, 10.0, 20.0), // height past the bottom edge
            (100.0, 0.0, 1.0, 10.0), // origin on the right edge
            (0.0, 100.0, 10.0, 1.0), // origin on the bottom edge
            (0.0, 0.0, 101.0, 10.0), // width alone is too large
            (0.0, 0.0, 10.0, 101.0), // height alone is too large
        ] {
            assert_eq!(capture_clip((100.0, 100.0), Some(requested)), None);
        }
    }

    #[test]
    fn a_real_one_pixel_overflow_is_not_hidden_by_the_fractional_slack() {
        assert_eq!(
            capture_clip((100.0, 100.0), Some((0.0, 0.0, 100.000_001, 10.0))),
            None
        );
        assert_eq!(
            capture_clip((100.0, 100.0), Some((0.0, 0.0, 10.0, 100.000_001))),
            None
        );
    }

    #[test]
    fn non_finite_viewports_and_rects_are_denied() {
        for viewport in [
            (f64::NAN, 800.0),
            (1280.0, f64::NAN),
            (f64::INFINITY, 800.0),
            (1280.0, f64::NEG_INFINITY),
            (0.0, 800.0),
            (1280.0, 0.0),
            (-1.0, 800.0),
            (1280.0, -1.0),
        ] {
            assert_eq!(capture_clip(viewport, None), None);
            assert_eq!(capture_clip(viewport, Some((0.0, 0.0, 10.0, 10.0))), None);
        }
        for requested in [
            (f64::NAN, 0.0, 10.0, 10.0),
            (0.0, f64::NAN, 10.0, 10.0),
            (0.0, 0.0, f64::NAN, 10.0),
            (0.0, 0.0, 10.0, f64::NAN),
            (f64::INFINITY, 0.0, 10.0, 10.0),
            (0.0, f64::NEG_INFINITY, 10.0, 10.0),
            (0.0, 0.0, f64::INFINITY, 10.0),
            (0.0, 0.0, 10.0, f64::INFINITY),
        ] {
            assert_eq!(capture_clip((100.0, 100.0), Some(requested)), None);
        }
    }

    #[test]
    fn document_clip_adds_scroll_without_scaling() {
        assert_eq!(
            document_clip((10.0, 20.0, 300.0, 200.0), (0.0, 0.0)),
            Some((10.0, 20.0, 300.0, 200.0))
        );
        assert_eq!(
            document_clip((10.0, 20.0, 300.0, 200.0), (40.5, 900.25)),
            Some((50.5, 920.25, 300.0, 200.0))
        );
        // A scrolled page's viewport rect is not already a document rect.
        assert_eq!(
            document_clip((0.0, 0.0, 100.0, 50.0), (0.0, 1200.0)),
            Some((0.0, 1200.0, 100.0, 50.0))
        );
    }

    #[test]
    fn document_clip_denies_invalid_scroll_and_negative_document_origin() {
        assert_eq!(document_clip((0.0, 0.0, 10.0, 10.0), (f64::NAN, 0.0)), None);
        assert_eq!(
            document_clip((0.0, 0.0, 10.0, 10.0), (0.0, f64::INFINITY)),
            None
        );
        assert_eq!(document_clip((0.0, 0.0, 10.0, 10.0), (-1.0, 0.0)), None);
        // A positive scroll cannot rescue a viewport rectangle that starts
        // outside the viewport.
        assert_eq!(document_clip((-10.0, 0.0, 10.0, 10.0), (20.0, 0.0)), None);
        assert_eq!(document_clip((0.0, 0.0, 0.0, 10.0), (0.0, 0.0)), None);
    }
}

// Native full-page capture for one embedded Browser page.
//
// This is the thin, bounded bridge between the parent's existing per-tab
// command path and the accepted `browser_direct::full_capture` engine:
//
//   Page.getLayoutMetrics -> CaptureMetrics -> plan_full_page_tiles
//   for each tile, sequentially:
//       verifier -> Page.captureScreenshot -> base64 -> bounded PNG decode
//       -> FullPageRun::push -> verifier
//   verifier -> FullPageRun::finish -> bounded PNG encode
//
// The parent owns the tab/page lifetime, the existing `CaptureLease`, the
// privacy and current-page checks, the coordinated request deadline, and all
// media staging/publishing. This module only calls `super::devtools` for the
// two read/capture methods above and returns encoded bytes in memory.
//
// It never retries a failed tile, never foregrounds or unmutes a page, never
// changes scroll or visibility, never dispatches input, never evaluates
// page JavaScript, and never opens or writes a path. A verifier supplied by
// the parent is called before and after every tile and once more before the
// completed bytes are encoded; if it returns `None` the run is rejected with
// no image.
//
// Adapted from Orca's pinned full-page capture:
//   src/main/browser/cdp/commands/cdp-full-page-screenshot.ts
//   src/main/browser/cdp/commands/cdp-capture-scale.ts
//   src/main/browser/cdp/commands/cdp-screenshot.ts
// at 1d0435cbba5ac4665fe71b2db2e3486fb2920005 (MIT; see ORCA-LICENSE).
// Copyright (c) 2026 Lovecast Inc.
// The engine and planner themselves live in `browser_direct::full_capture`
// and retain their T3 Code / Orca notices there.

use super::full_capture;
use gpui_kit::AsyncApp;
use serde_json::{json, Value};
use std::future::Future;
use std::io::{self, Write};
use std::pin::Pin;
use threadbear_web::PanelPage;

/// The final encoded image cap. The engine already bounds the RGBA canvas to
/// 32 MP; this keeps a noisy PNG from growing without bound in the encoder.
const MAX_OUTPUT_BYTES: usize = 64 * 1024 * 1024;

/// A finished PNG, still only in memory. The parent encodes it for the wire
/// and hands it to its existing private media store; there is no path here.
pub(super) struct NativeImage {
    pub(super) png: Vec<u8>,
    pub(super) width: u32,
    pub(super) height: u32,
}

impl NativeImage {
    pub(super) fn png(&self) -> &[u8] {
        &self.png
    }

    pub(super) fn into_png(self) -> Vec<u8> {
        self.png
    }

    pub(super) fn dimensions(&self) -> (u32, u32) {
        (self.width, self.height)
    }
}

/// A stable, explicit refusal. `NotExecuted` means no tile was requested;
/// `Incomplete` means at least one tile was requested or accepted, so bytes
/// may exist but must not be published. Both are safe to show to an agent.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum NativeCaptureError {
    NotExecuted(&'static str),
    Incomplete(&'static str),
}

impl NativeCaptureError {
    pub(super) fn said(&self) -> &'static str {
        match self {
            Self::NotExecuted(reason) | Self::Incomplete(reason) => reason,
        }
    }

    pub(super) fn attempted(&self) -> bool {
        matches!(self, Self::Incomplete(_))
    }
}

impl std::fmt::Display for NativeCaptureError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.said())
    }
}

impl std::error::Error for NativeCaptureError {}

/// The parent's answer for the same safe page. It is deliberately only the
/// stable owner identity and renderer density; the helper takes the actual
/// viewport/content/scroll from `Page.getLayoutMetrics`.
///
/// The verifier must return `Some` only when all of these are still true:
/// the same tab, document, frame and isolated world; the page is safe and
/// current; the renderer screenshot stamp and host layout have not changed;
/// and no foreground, mute, scroll, navigation or user-input change occurred.
/// `device_pixel_ratio` is the page's current renderer ratio.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct VerifiedPage {
    pub(super) tab: u64,
    pub(super) document: u64,
    pub(super) frame: u64,
    pub(super) device_pixel_ratio: f64,
}

/// A dynamic async verifier supplied by the parent. It is called repeatedly
/// around a capture; it must not capture, mutate or select the page. Returning
/// `None` is a complete rejection of the run.
pub(super) trait PageVerifier {
    fn verify<'a>(&'a mut self) -> Pin<Box<dyn Future<Output = Option<VerifiedPage>> + 'a>>;
}

/// The CSS/document/device split from Orca's `readCaptureViewport`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct CaptureMetrics {
    /// Visible page area in CSS pixels of the document.
    pub(super) viewport: (f64, f64),
    /// Document content size in CSS pixels, rounded up.
    pub(super) content: (f64, f64),
    /// Layout viewport's document offset (`cssVisualViewport.pageX/pageY`).
    pub(super) scroll: (f64, f64),
    /// `clip.scale` that keeps a tile within the drawn surface.
    pub(super) scale: f64,
    /// Image pixels one CSS pixel becomes at that scale.
    pub(super) pixels_per_css_pixel: f64,
    /// Device pixels the page actually draws, when reported.
    pub(super) surface: Option<(u32, u32)>,
    /// True when the emulated ratio differs from the drawn surface.
    pub(super) emulated_density: bool,
}

fn number(value: &Value, key: &str) -> Option<f64> {
    value.get(key)?.as_f64().filter(|number| number.is_finite())
}

fn positive(value: &Value, key: &str) -> Option<f64> {
    number(value, key).filter(|number| *number > 0.0)
}

/// `None` means invalid; `Some(None)` means absent or null; `Some(Some(n))`
/// means a valid positive number.
fn optional_positive(value: &Value, key: &str) -> Option<Option<f64>> {
    match value.get(key) {
        None | Some(Value::Null) => Some(None),
        Some(inner) => inner
            .as_f64()
            .filter(|number| number.is_finite() && *number > 0.0)
            .map(Some),
    }
}

/// Read the exact fields Orca uses from `Page.getLayoutMetrics`.
///
/// Everything here is CSS pixels or device pixels explicitly; no pane width
/// and no assumed device-pixel ratio is used. The caller supplies the ratio it
/// verified from the same renderer.
pub(super) fn read_capture_metrics(
    metrics: &Value,
    device_pixel_ratio: f64,
) -> Option<CaptureMetrics> {
    if !device_pixel_ratio.is_finite() || device_pixel_ratio <= 0.0 {
        return None;
    }
    let content = metrics.get("cssContentSize")?;
    let visual = metrics.get("cssVisualViewport")?;
    let content_width = positive(content, "width")?;
    let content_height = positive(content, "height")?;
    let client_width = positive(visual, "clientWidth")?;
    let client_height = positive(visual, "clientHeight")?;
    let page_x = number(visual, "pageX")?;
    let page_y = number(visual, "pageY")?;
    let page_scale = optional_positive(visual, "scale")?.unwrap_or(1.0);
    let zoom = optional_positive(visual, "zoom")?.unwrap_or(1.0);

    let surface_density = match metrics.get("visualViewport") {
        None | Some(Value::Null) => None,
        Some(viewport) => Some(positive(viewport, "clientWidth")? / client_width),
    };
    let emulated_density =
        surface_density.is_some_and(|density| (device_pixel_ratio - density).abs() > 0.01);
    let drawn = surface_density.map(|density| {
        (
            client_width * page_scale * density,
            client_height * page_scale * density,
        )
    });
    let surface = match drawn {
        None => None,
        Some((width, height)) => {
            if !width.is_finite()
                || !height.is_finite()
                || width < 1.0
                || height < 1.0
                || width > f64::from(u32::MAX)
                || height > f64::from(u32::MAX)
            {
                return None;
            }
            let width = width.floor() as u32;
            let height = height.floor() as u32;
            if width == 0 || height == 0 {
                return None;
            }
            Some((width, height))
        }
    };

    let scale = if emulated_density {
        let (drawn_width, drawn_height) = drawn?;
        let (surface_width, surface_height) = surface?;
        let fit =
            (f64::from(surface_width) / drawn_width).min(f64::from(surface_height) / drawn_height);
        (drawn_width / client_width) * zoom * fit / device_pixel_ratio
    } else {
        1.0
    };
    if !scale.is_finite() || scale <= 0.0 {
        return None;
    }
    let pixels_per_css_pixel = (scale * device_pixel_ratio) / zoom;
    if !pixels_per_css_pixel.is_finite() || pixels_per_css_pixel <= 0.0 {
        return None;
    }

    let content_width = content_width.ceil();
    let content_height = content_height.ceil();
    if !content_width.is_finite()
        || !content_height.is_finite()
        || content_width <= 0.0
        || content_height <= 0.0
    {
        return None;
    }

    Some(CaptureMetrics {
        viewport: (client_width, client_height),
        content: (content_width, content_height),
        scroll: (page_x, page_y),
        scale,
        pixels_per_css_pixel,
        surface,
        emulated_density,
    })
}

fn same_page(left: &VerifiedPage, right: &VerifiedPage) -> bool {
    left.tab == right.tab
        && left.document == right.document
        && left.frame == right.frame
        && left.device_pixel_ratio == right.device_pixel_ratio
}

async fn verify_page(
    verifier: &mut dyn PageVerifier,
    attempted: bool,
) -> Result<VerifiedPage, NativeCaptureError> {
    verifier.verify().await.ok_or(if attempted {
        NativeCaptureError::Incomplete("The page changed while its image was being captured.")
    } else {
        NativeCaptureError::NotExecuted("The page is not the same safe page.")
    })
}

struct DecodedTile {
    png: Vec<u8>,
    rgba: Vec<u8>,
    width: u32,
    height: u32,
}

/// Decode one PNG tile only after checking its header dimensions and total
/// allocation. The engine checks the same dimensions again against the plan.
fn decode_tile(png: Vec<u8>, max_tile_bytes: usize) -> Result<DecodedTile, NativeCaptureError> {
    const IEND: &[u8] = b"\0\0\0\0IEND\xaeB`\x82";
    if png.len() > max_tile_bytes {
        return Err(NativeCaptureError::Incomplete("A page tile was too large."));
    }
    if !png.ends_with(IEND) {
        return Err(NativeCaptureError::Incomplete(
            "A page tile was not a complete PNG image.",
        ));
    }
    let (width, height) = threadbear_core::folders::picture_size(&png)
        .filter(|(width, height)| {
            *width > 0
                && *height > 0
                && *width <= full_capture::MAX_FULL_PAGE_EDGE_PX
                && *height <= full_capture::MAX_FULL_PAGE_EDGE_PX
                && u64::from(*width) * u64::from(*height) <= full_capture::MAX_FULL_PAGE_PIXELS
        })
        .ok_or(NativeCaptureError::Incomplete(
            "A page tile had invalid dimensions.",
        ))?;
    let rgba_bytes = usize::try_from(
        u64::from(width)
            .checked_mul(u64::from(height))
            .and_then(|pixels| pixels.checked_mul(4))
            .ok_or(NativeCaptureError::Incomplete(
                "A page tile was too large to decode.",
            ))?,
    )
    .map_err(|_| NativeCaptureError::Incomplete("A page tile was too large to decode."))?;
    let picture = image::load_from_memory_with_format(&png, image::ImageFormat::Png)
        .map_err(|_| NativeCaptureError::Incomplete("A page tile could not be decoded."))?;
    let picture = picture.into_rgba8();
    if picture.width() != width || picture.height() != height {
        return Err(NativeCaptureError::Incomplete(
            "A page tile decoded to the wrong size.",
        ));
    }
    let rgba = picture.into_raw();
    if rgba.len() != rgba_bytes {
        return Err(NativeCaptureError::Incomplete(
            "A page tile decoded to incomplete pixels.",
        ));
    }
    Ok(DecodedTile {
        png,
        rgba,
        width,
        height,
    })
}

fn base64_limit(max_tile_bytes: usize) -> Option<usize> {
    let groups = max_tile_bytes.checked_div(3)?;
    groups
        .checked_mul(4)?
        .checked_add(if max_tile_bytes.is_multiple_of(3) {
            0
        } else {
            4
        })?
        .checked_add(8)
}

struct LimitedWriter {
    bytes: Vec<u8>,
    limit: usize,
}

impl LimitedWriter {
    fn new(limit: usize) -> Self {
        Self {
            bytes: Vec::new(),
            limit,
        }
    }

    fn into_inner(self) -> Vec<u8> {
        self.bytes
    }
}

impl Write for LimitedWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let next = self
            .bytes
            .len()
            .checked_add(buf.len())
            .ok_or_else(|| io::Error::other("the encoded image is too large"))?;
        if next > self.limit {
            return Err(io::Error::other("the encoded image is too large"));
        }
        self.bytes.extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn encode_png(image: full_capture::FullPageImage) -> Result<NativeImage, NativeCaptureError> {
    use image::ImageEncoder as _;

    let (width, height) = (image.width(), image.height());
    let rgba = image.into_rgba();
    let expected = usize::try_from(
        u64::from(width)
            .checked_mul(u64::from(height))
            .and_then(|pixels| pixels.checked_mul(4))
            .ok_or(NativeCaptureError::Incomplete(
                "The page image was too large to encode.",
            ))?,
    )
    .map_err(|_| NativeCaptureError::Incomplete("The page image was too large to encode."))?;
    if rgba.len() != expected {
        return Err(NativeCaptureError::Incomplete(
            "The page image had incomplete pixels.",
        ));
    }
    let mut writer = LimitedWriter::new(MAX_OUTPUT_BYTES);
    image::codecs::png::PngEncoder::new(&mut writer)
        .write_image(&rgba, width, height, image::ExtendedColorType::Rgba8)
        .map_err(|_| NativeCaptureError::Incomplete("The page image could not be encoded."))?;
    let png = writer.into_inner();
    if png.len() > MAX_OUTPUT_BYTES {
        return Err(NativeCaptureError::Incomplete(
            "The encoded page image was too large.",
        ));
    }
    Ok(NativeImage { png, width, height })
}

/// Capture one full page of an already-authorized embedded Browser page.
///
/// The caller must already hold the existing per-page `CaptureLease` and have
/// passed the parent's privacy/current-page checks. `deadline_ms` is an
/// absolute millisecond on the same clock as `super::millis()`. The parent's
/// verifier is called before and after every tile and once more before the
/// final encoding; any `None` returns no image.
///
/// The loop is strictly sequential and never retries a tile. A failure after a
/// tile was requested is `Incomplete`; a failure before that is `NotExecuted`.
pub(super) async fn capture_full_page(
    page: &PanelPage,
    verifier: &mut dyn PageVerifier,
    cx: &AsyncApp,
    deadline_ms: u64,
    limits: full_capture::Limits,
) -> Result<NativeImage, NativeCaptureError> {
    let now = super::millis();
    if now >= deadline_ms {
        return Err(NativeCaptureError::NotExecuted(
            "The capture expired before it started.",
        ));
    }

    let first = verify_page(verifier, false).await?;
    let metrics_value = super::devtools(page, "Page.getLayoutMetrics", json!({}), cx)
        .await
        .ok_or(NativeCaptureError::NotExecuted(
            "The page's layout was unavailable.",
        ))?;
    let metrics = read_capture_metrics(&metrics_value, first.device_pixel_ratio).ok_or(
        NativeCaptureError::NotExecuted("The page's capture layout was invalid."),
    )?;
    let after_metrics = verify_page(verifier, false).await?;
    if !same_page(&first, &after_metrics) {
        return Err(NativeCaptureError::NotExecuted(
            "The page changed before capture began.",
        ));
    }

    let plan = full_capture::plan_full_page_tiles(
        metrics.viewport,
        metrics.content,
        metrics.surface,
        metrics.pixels_per_css_pixel,
        metrics.scale,
    )
    .ok_or(NativeCaptureError::NotExecuted(
        "The page is too large to capture as one image.",
    ))?;
    if plan.tiles() == 0 {
        return Err(NativeCaptureError::NotExecuted(
            "The page has no capturable area.",
        ));
    }

    let stamp = full_capture::CaptureStamp {
        tab: after_metrics.tab,
        document: after_metrics.document,
        frame: after_metrics.frame,
        viewport: metrics.viewport,
        content: metrics.content,
        scroll: metrics.scroll,
    };
    let started = super::millis();
    if started >= deadline_ms {
        return Err(NativeCaptureError::NotExecuted(
            "The capture expired before the first tile.",
        ));
    }
    let run_limits = full_capture::Limits {
        deadline_ms: deadline_ms
            .saturating_sub(started)
            .min(full_capture::FULL_PAGE_DEADLINE_MS),
        ..limits
    };
    let run_plan = plan.clone();
    let mut run = cx
        .background_executor()
        .spawn(async move { full_capture::FullPageRun::new(run_plan, stamp, run_limits, started) })
        .await
        .map_err(|error| NativeCaptureError::NotExecuted(error.said()))?;

    let mut attempted_any = false;
    for (row_index, row) in plan.rows.iter().enumerate() {
        for (column_index, column) in plan.columns.iter().enumerate() {
            if super::millis() >= deadline_ms {
                return Err(if attempted_any {
                    NativeCaptureError::Incomplete("The capture expired before every tile arrived.")
                } else {
                    NativeCaptureError::NotExecuted("The capture expired before the first tile.")
                });
            }
            let checked = verify_page(verifier, attempted_any).await?;
            if !same_page(&after_metrics, &checked) {
                return Err(if attempted_any {
                    NativeCaptureError::Incomplete(
                        "The page changed while its image was being captured.",
                    )
                } else {
                    NativeCaptureError::NotExecuted("The page changed before the first tile.")
                });
            }
            if super::millis() >= deadline_ms {
                return Err(if attempted_any {
                    NativeCaptureError::Incomplete("The capture expired before every tile arrived.")
                } else {
                    NativeCaptureError::NotExecuted("The capture expired before the first tile.")
                });
            }

            attempted_any = true;
            let params = json!({
                "format": "png",
                "captureBeyondViewport": true,
                "clip": {
                    "x": column.start,
                    "y": row.start,
                    "width": column.length,
                    "height": row.length,
                    "scale": plan.scale,
                },
            });
            let photo = super::devtools(page, "Page.captureScreenshot", params, cx)
                .await
                .ok_or(NativeCaptureError::Incomplete(
                    "A page tile did not arrive.",
                ))?;
            let data =
                photo
                    .get("data")
                    .and_then(Value::as_str)
                    .ok_or(NativeCaptureError::Incomplete(
                        "A page tile had no image data.",
                    ))?;
            let max_tile_bytes = limits.max_tile_bytes.clamp(1, full_capture::MAX_TILE_BYTES);
            let max_base64 = base64_limit(max_tile_bytes).ok_or(NativeCaptureError::Incomplete(
                "The page tile limit was invalid.",
            ))?;
            if data.len() > max_base64 {
                return Err(NativeCaptureError::Incomplete("A page tile was too large."));
            }
            let png = threadbear_core::folders::base64_decode(data).ok_or(
                NativeCaptureError::Incomplete("A page tile's image data was invalid."),
            )?;
            let decoded = cx
                .background_executor()
                .spawn(async move { decode_tile(png, max_tile_bytes) })
                .await?;
            let control = full_capture::CaptureControl {
                cancelled: false,
                now_ms: super::millis(),
            };
            run.push(
                full_capture::TileFrame {
                    column: column_index,
                    row: row_index,
                    png: &decoded.png,
                    rgba: &decoded.rgba,
                    width: decoded.width,
                    height: decoded.height,
                    stamp,
                },
                &control,
            )
            .map_err(|error| NativeCaptureError::Incomplete(error.said()))?;
            drop(decoded);

            let checked = verify_page(verifier, true).await?;
            if !same_page(&after_metrics, &checked) {
                return Err(NativeCaptureError::Incomplete(
                    "The page changed while its image was being captured.",
                ));
            }
        }
    }

    let checked = verify_page(verifier, true).await?;
    if !same_page(&after_metrics, &checked) {
        return Err(NativeCaptureError::Incomplete(
            "The page changed before its image was completed.",
        ));
    }
    if super::millis() >= deadline_ms {
        return Err(NativeCaptureError::Incomplete(
            "The capture expired before its image was completed.",
        ));
    }

    let control = full_capture::CaptureControl {
        cancelled: false,
        now_ms: super::millis(),
    };
    let image = run
        .finish(&control)
        .map_err(|error| NativeCaptureError::Incomplete(error.said()))?;
    let encoded = cx
        .background_executor()
        .spawn(async move { encode_png(image) })
        .await?;
    if super::millis() >= deadline_ms {
        return Err(NativeCaptureError::Incomplete(
            "The capture expired before its image was delivered.",
        ));
    }
    Ok(encoded)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn close(left: f64, right: f64) -> bool {
        (left - right).abs() <= 1e-9
    }

    #[test]
    fn desktop_metrics_are_css_pixels_with_no_surface() {
        let metrics = read_capture_metrics(
            &json!({
                "cssContentSize": {"width": 1200.2, "height": 900.1},
                "cssVisualViewport": {
                    "pageX": 0.0, "pageY": 12.5,
                    "clientWidth": 1000.0, "clientHeight": 800.0
                }
            }),
            1.0,
        )
        .expect("desktop metrics");
        assert_eq!(metrics.viewport, (1000.0, 800.0));
        assert_eq!(metrics.content, (1201.0, 901.0));
        assert_eq!(metrics.scroll, (0.0, 12.5));
        assert_eq!(metrics.scale, 1.0);
        assert_eq!(metrics.pixels_per_css_pixel, 1.0);
        assert_eq!(metrics.surface, None);
        assert!(!metrics.emulated_density);
    }

    #[test]
    fn emulated_density_uses_the_drawn_surface() {
        let metrics = read_capture_metrics(
            &json!({
                "cssContentSize": {"width": 800.0, "height": 600.0},
                "cssVisualViewport": {
                    "pageX": 0.0, "pageY": 0.0,
                    "clientWidth": 400.0, "clientHeight": 300.0
                },
                "visualViewport": {"clientWidth": 800.0}
            }),
            1.0,
        )
        .expect("emulated metrics");
        assert_eq!(metrics.viewport, (400.0, 300.0));
        assert_eq!(metrics.content, (800.0, 600.0));
        assert_eq!(metrics.surface, Some((800, 600)));
        assert!(metrics.emulated_density);
        assert!(close(metrics.scale, 2.0));
        assert!(close(metrics.pixels_per_css_pixel, 2.0));
    }

    #[test]
    fn a_device_ratio_scales_pixels_without_a_surface() {
        let metrics = read_capture_metrics(
            &json!({
                "cssContentSize": {"width": 800.0, "height": 600.0},
                "cssVisualViewport": {
                    "pageX": 0.0, "pageY": 0.0,
                    "clientWidth": 400.0, "clientHeight": 300.0
                }
            }),
            2.0,
        )
        .expect("2x metrics");
        assert_eq!(metrics.surface, None);
        assert!(!metrics.emulated_density);
        assert_eq!(metrics.scale, 1.0);
        assert_eq!(metrics.pixels_per_css_pixel, 2.0);
    }

    #[test]
    fn page_scale_and_zoom_stay_in_the_pixel_ratio() {
        let metrics = read_capture_metrics(
            &json!({
                "cssContentSize": {"width": 800.0, "height": 600.0},
                "cssVisualViewport": {
                    "pageX": 0.0, "pageY": 0.0,
                    "clientWidth": 400.0, "clientHeight": 300.0,
                    "scale": 1.0, "zoom": 2.0
                },
                "visualViewport": {"clientWidth": 800.0}
            }),
            1.0,
        )
        .expect("zoom metrics");
        assert!(metrics.emulated_density);
        assert_eq!(metrics.surface, Some((800, 600)));
        assert!(close(metrics.scale, 4.0));
        assert!(close(metrics.pixels_per_css_pixel, 2.0));
    }

    #[test]
    fn malformed_metrics_are_refused() {
        for (value, ratio) in [
            (json!({}), 1.0),
            (
                json!({"cssVisualViewport": {"pageX": 0, "pageY": 0, "clientWidth": 1, "clientHeight": 1}}),
                1.0,
            ),
            (
                json!({
                    "cssContentSize": {"width": 10, "height": 10},
                    "cssVisualViewport": {"pageX": 0, "pageY": 0, "clientWidth": 0, "clientHeight": 10}
                }),
                1.0,
            ),
            (
                json!({
                    "cssContentSize": {"width": 10, "height": 10},
                    "cssVisualViewport": {"clientWidth": 10, "clientHeight": 10}
                }),
                1.0,
            ),
            (
                json!({
                    "cssContentSize": {"width": 10, "height": 10},
                    "cssVisualViewport": {"pageX": 0, "pageY": 0, "clientWidth": 10, "clientHeight": 10}
                }),
                0.0,
            ),
            (
                json!({
                    "cssContentSize": {"width": 10, "height": 10},
                    "cssVisualViewport": {"pageX": 0, "pageY": 0, "clientWidth": 10, "clientHeight": 10},
                    "visualViewport": {"clientWidth": 0}
                }),
                1.0,
            ),
        ] {
            assert_eq!(read_capture_metrics(&value, ratio), None);
        }
    }

    #[test]
    fn verified_page_identity_is_exact() {
        let page = VerifiedPage {
            tab: 1,
            document: 2,
            frame: 3,
            device_pixel_ratio: 2.0,
        };
        assert!(same_page(&page, &page));
        assert!(!same_page(
            &page,
            &VerifiedPage {
                document: 4,
                ..page
            }
        ));
    }

    #[test]
    fn base64_limit_covers_padding_and_refuses_overflow() {
        assert_eq!(base64_limit(1), Some(12));
        assert_eq!(base64_limit(3), Some(12));
        assert_eq!(base64_limit(4), Some(16));
        assert!(base64_limit(usize::MAX).is_none());
    }

    #[test]
    fn decode_tile_refuses_incomplete_or_oversized_bytes_before_decoding() {
        assert!(matches!(
            decode_tile(vec![0; 4], 16),
            Err(NativeCaptureError::Incomplete(_))
        ));
        assert!(matches!(
            decode_tile(vec![0; 20], 4),
            Err(NativeCaptureError::Incomplete(_))
        ));
    }

    #[test]
    fn limited_writer_never_crosses_the_cap() {
        let mut writer = LimitedWriter::new(4);
        writer.write_all(b"abcd").unwrap();
        assert_eq!(writer.bytes, b"abcd");
        assert!(writer.write_all(b"e").is_err());
        assert_eq!(writer.bytes, b"abcd");
    }

    #[test]
    fn the_native_result_and_error_say_what_happened() {
        let image = NativeImage {
            png: vec![1u8, 2, 3],
            width: 4,
            height: 5,
        };
        assert_eq!(image.png(), &[1u8, 2, 3]);
        assert_eq!(image.dimensions(), (4, 5));
        assert_eq!(image.into_png(), vec![1u8, 2, 3]);

        let refused = NativeCaptureError::NotExecuted("refused");
        assert_eq!(refused.said(), "refused");
        assert!(!refused.attempted());
        let partial = NativeCaptureError::Incomplete("partial");
        assert_eq!(partial.said(), "partial");
        assert!(partial.attempted());
    }
}

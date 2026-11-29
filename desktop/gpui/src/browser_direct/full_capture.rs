// Full-page composition for the embedded browser.
//
// The CEF side owns the only capture engine and the parent (`browser_direct.rs`)
// owns the DevTools calls, tab/page lifetime and the private artifact store.
// This module only:
//   * plans bounded CSS-pixel tiles (the one layout algorithm, ported from
//     Orca's `planFullPageTiles`/`spans`),
//   * validates the PNG header, declared dimensions, ownership stamp, order,
//     byte caps and pixel seams of every tile the parent delivers, and
//   * composes the accepted tiles into one bounded RGBA buffer.
//
// Nothing here opens a path, writes a file, selects/focuses a tab, changes
// hidden/mute state, dispatches input, starts a recording, prints a PDF or
// decodes an archive. A completed image is not an artifact: the parent must
// pass it through the repo's existing private media staging and verify the
// encoded byte count and dimensions again, then commit and return that
// store's opaque typed handle. Existing paths to reuse, not replace:
// `threadbear_core::private_file::write` (fresh owner-only temp, sync, atomic
// rename), `composer::stage_private`/`write_staged` (the private temporary
// picture handoff), and the Runner's `media.import`/`media.ts`
// `saveBase64Image` (owner-only temp, sniffed type, rename into the thread's
// media/inbox). Never publish partial bytes, a caller-supplied path or a
// path of our own. `not_executed` means `attempted_tiles() == 0`; incomplete
// bytes means a tile was attempted and the run failed.
//
// CAP-06 read-side limit: reading a hidden tab must not make it visible. The
// parent holds the existing per-tab capture/ownership lease, keeps the page
// hidden and muted, pauses viewer screencasts rather than starting another
// capture engine, and returns a clear timeout/cancellation instead of calling
// `set_hidden(false)`, unmuting, foregrounding or sending input. This module
// only reads RGBA already delivered to it.
//
// CAP-03 (recording) is deliberately absent here. CAP-04 PDF/print has its
// own path in `pdf_capture`/`pdf_artifact` and never composes a PNG. A ZIP or
// other container is refused; only a PNG tile of a bounded page is composed.
//
// Adapted from Orca's cdp-full-page-screenshot.ts and cdp-capture-scale.ts at
// 1d0435cbba5ac4665fe71b2db2e3486fb2920005 (bounded tile plan, spans and the
// stitch loop), and from T3 Code's ServerBrowserPage.ts at
// 46c0db9b2753a4b3501c039be16ff0bac8d86000 (CSS metrics, reading the reported
// image size rather than assuming it, and capture deadlines).
// Copyright (c) 2026 Lovecast Inc. (MIT; see ORCA-LICENSE).
// Copyright (c) 2026 T3 Tools Inc. (MIT; see T3-LICENSE).

/// The largest image edge Chromium's texture path handles reliably.
pub(super) const MAX_FULL_PAGE_EDGE_PX: u32 = 16_384;
/// Stitching and encoding happen on the parent: 32 MP is already a large
/// canvas (about 128 MB at RGBA) and seconds of main-thread work.
pub(super) const MAX_FULL_PAGE_PIXELS: u64 = 32 * 1024 * 1024;
/// A long page is captured one tile at a time; this keeps the request bounded.
pub(super) const MAX_FULL_PAGE_TILES: usize = 32;
/// Guards the shrink loop against a pathological input that cannot converge.
const MAX_SHRINK_STEPS: usize = 64;
/// One tile is a bounded PNG; the parent may lower this through `Limits`.
pub(super) const MAX_TILE_BYTES: usize = 16 * 1024 * 1024;
/// All accepted tile PNGs together, before composition or encoding.
pub(super) const MAX_TOTAL_TILE_BYTES: usize = 64 * 1024 * 1024;
/// Orca stops issuing tiles in time for one last tile to finish inside the
/// CLI's 60-second request timeout.
pub(super) const FULL_PAGE_DEADLINE_MS: u64 = 45_000;

/// One tile's CSS-pixel span and its pixel placement in the stitched image.
///
/// `start`/`length` are the document CSS-pixel rectangle to pass to
/// `Page.captureScreenshot`. `offset`/`size` are the device-pixel destination
/// in the final image. Adjacent spans overlap by up to one CSS pixel so a
/// rounded edge cannot leave a gap; the destination is contiguous.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct TileSpan {
    pub(super) start: f64,
    pub(super) length: f64,
    pub(super) offset: u32,
    pub(super) size: u32,
}

/// A bounded full-page capture plan. `columns` and `rows` are ordered from
/// the document origin; their spans do not include scroll, because Chromium
/// treats a clip as a document rectangle.
#[derive(Clone, Debug, PartialEq)]
pub(super) struct TilePlan {
    /// The `clip.scale` to send for every tile (normally 1.0).
    pub(super) scale: f64,
    /// Image pixels produced by one CSS pixel at the planned scale. This is
    /// already multiplied by the planner's shrink and is what validates a
    /// delivered tile's PNG dimensions; it is not the CSS width.
    pub(super) pixels_per_css_pixel: f64,
    /// The visible CSS size and document CSS content size this plan came
    /// from. A tile's `CaptureStamp` must carry exactly these, so a resize or
    /// relayout between the plan and the run is refused.
    pub(super) viewport: (f64, f64),
    pub(super) content: (f64, f64),
    pub(super) columns: Vec<TileSpan>,
    pub(super) rows: Vec<TileSpan>,
}

impl TilePlan {
    pub(super) fn tiles(&self) -> usize {
        self.columns.len().saturating_mul(self.rows.len())
    }

    /// The stitched image size in device pixels. The planner has already
    /// checked it against the edge and pixel budgets.
    pub(super) fn image_size(&self) -> (u32, u32) {
        let width = self.columns.iter().map(|span| span.size).sum();
        let height = self.rows.iter().map(|span| span.size).sum();
        (width, height)
    }
}

/// Which tab/document/viewport produced a plan and each tile.
///
/// The parent fills these from the same JS/Cef stamp it already uses for the
/// viewport screenshot. Every field must be copied, not recomputed: a resize,
/// navigation, reload, frame swap or scroll between the plan and any tile
/// changes at least one field, and the run rejects the tile. `tab` is the
/// parent's opaque owner/generation token, never a path or URL.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct CaptureStamp {
    pub(super) tab: u64,
    pub(super) document: u64,
    pub(super) frame: u64,
    pub(super) viewport: (f64, f64),
    pub(super) content: (f64, f64),
    pub(super) scroll: (f64, f64),
}

/// A PNG tile exactly as the parent decoded it. `png` is the encoded bytes
/// (for the header/byte caps); `rgba` is the bounded decode of that same PNG
/// as 8-bit RGBA, `width * height * 4` bytes. The parent must use its existing
/// bounded PNG decoder; this module never trusts the header alone as proof
/// that a tile was painted.
#[derive(Clone, Copy)]
pub(super) struct TileFrame<'a> {
    pub(super) column: usize,
    pub(super) row: usize,
    pub(super) png: &'a [u8],
    pub(super) rgba: &'a [u8],
    pub(super) width: u32,
    pub(super) height: u32,
    pub(super) stamp: CaptureStamp,
}

/// The parent's request state at one point in the run. `now_ms` is a
/// monotonic millisecond clock (the same clock as `FullPageRun::new`'s
/// `started_ms`); `cancelled` is set by the existing request token/disconnect.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct CaptureControl {
    pub(super) cancelled: bool,
    pub(super) now_ms: u64,
}

/// Caps the parent may lower, but not raise above the module constants.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Limits {
    pub(super) max_tile_bytes: usize,
    pub(super) max_total_bytes: usize,
    pub(super) deadline_ms: u64,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            max_tile_bytes: MAX_TILE_BYTES,
            max_total_bytes: MAX_TOTAL_TILE_BYTES,
            deadline_ms: FULL_PAGE_DEADLINE_MS,
        }
    }
}

impl Limits {
    fn bounded(self) -> Self {
        Self {
            max_tile_bytes: self.max_tile_bytes.clamp(1, MAX_TILE_BYTES),
            max_total_bytes: self.max_total_bytes.clamp(1, MAX_TOTAL_TILE_BYTES),
            deadline_ms: self.deadline_ms.min(FULL_PAGE_DEADLINE_MS),
        }
    }
}

/// Why a run could not complete. `said` is safe to return to an agent: it
/// never includes a URL, path, pixel content or page text.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum CaptureError {
    InvalidPlan,
    InvalidStamp,
    TooManyPixels,
    OutOfMemory,
    Cancelled,
    Deadline,
    TileOutOfOrder,
    StampChanged,
    TileTooLarge,
    TotalBytesTooLarge,
    NotPng,
    WrongPngSize,
    WrongPixelBuffer,
    SeamMismatch,
    SeamUnverified,
    TileMissing,
}

impl CaptureError {
    pub(super) fn said(self) -> &'static str {
        match self {
            Self::InvalidPlan => "The page's capture geometry is invalid.",
            Self::InvalidStamp => "The page's capture ownership stamp is invalid.",
            Self::TooManyPixels => "The page is too large to capture as one image.",
            Self::OutOfMemory => "There isn't enough memory to compose the page image.",
            Self::Cancelled => "The capture was cancelled.",
            Self::Deadline => "The page took too long to capture.",
            Self::TileOutOfOrder => "The page tiles arrived out of order.",
            Self::StampChanged => "The page changed while it was being captured.",
            Self::TileTooLarge => "A page tile was too large.",
            Self::TotalBytesTooLarge => "The page image was too large.",
            Self::NotPng => "A page tile was not a PNG image.",
            Self::WrongPngSize => "A page tile had the wrong size.",
            Self::WrongPixelBuffer => "A page tile's pixels were incomplete.",
            Self::SeamMismatch => "Page tiles did not meet at the same content.",
            Self::SeamUnverified => "Page tiles could not be checked at their seams.",
            Self::TileMissing => "The page image was incomplete.",
        }
    }
}

impl std::fmt::Display for CaptureError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.said())
    }
}

impl std::error::Error for CaptureError {}

/// Plan bounded full-page tiles from measured CSS metrics.
///
/// This is the archived W03 planner. The layout arithmetic is unchanged; the
/// resulting `TilePlan` also records `pixels_per_css_pixel`, the viewport and
/// the content size, so composition can bind a run to the same measurement
/// and validate each tile's reported size. A span that rounds to zero pixels
/// is refused because it cannot be painted or checked.
///
/// - `viewport`: visible CSS-pixel size (`cssVisualViewport.clientWidth` /
///   `clientHeight`, adjusted for page zoom).
/// - `content`: document CSS-pixel size (`cssContentSize`, rounded up).
/// - `surface`: device pixels the page actually draws, when the platform
///   reports them. A webview guest draws only its pane, so a clip taller than
///   the surface repeats content instead of extending the page.
/// - `pixels_per_css_pixel`: image pixels produced by one CSS pixel at
///   `clip.scale == 1` (the page's device scale, including emulation). This
///   is not the CSS width or the window's backing scale by itself.
/// - `clip_scale`: the base `clip.scale` to preserve (normally 1.0).
///
/// Returns `None` when the metrics are invalid, the content cannot be bounded,
/// or no surface is known and shrinking cannot reduce the tile count. The
/// caller still performs the captures sequentially, checks each frame, and
/// rejects a page that navigates or changes layout during the run. Geometry
/// here is not proof that a tile was painted.
pub(super) fn plan_full_page_tiles(
    viewport: (f64, f64),
    content: (f64, f64),
    surface: Option<(u32, u32)>,
    pixels_per_css_pixel: f64,
    clip_scale: f64,
) -> Option<TilePlan> {
    let (viewport_width, viewport_height) = viewport;
    let (content_width, content_height) = content;
    if !viewport_width.is_finite()
        || !viewport_height.is_finite()
        || viewport_width <= 0.0
        || viewport_height <= 0.0
        || !content_width.is_finite()
        || !content_height.is_finite()
        || content_width <= 0.0
        || content_height <= 0.0
        || !pixels_per_css_pixel.is_finite()
        || pixels_per_css_pixel <= 0.0
        || !clip_scale.is_finite()
        || clip_scale <= 0.0
    {
        return None;
    }
    if let Some((width, height)) = surface {
        if width == 0 || height == 0 {
            return None;
        }
    }

    let image_width = content_width * pixels_per_css_pixel;
    let image_height = content_height * pixels_per_css_pixel;
    if !image_width.is_finite()
        || !image_height.is_finite()
        || image_width <= 0.0
        || image_height <= 0.0
    {
        return None;
    }

    // Start at the largest scale that fits both budgets, then shrink further
    // only when the tile count is too high. The 0.99 factor makes progress
    // without undershooting the tile limit in a single step.
    let mut shrink = 1.0_f64.min(f64::from(MAX_FULL_PAGE_EDGE_PX) / image_width);
    shrink = shrink.min(f64::from(MAX_FULL_PAGE_EDGE_PX) / image_height);
    shrink = shrink.min((MAX_FULL_PAGE_PIXELS as f64 / (image_width * image_height)).sqrt());
    if !shrink.is_finite() || shrink <= 0.0 {
        return None;
    }

    for _ in 0..MAX_SHRINK_STEPS {
        let scaled_pixels_per_css_pixel = pixels_per_css_pixel * shrink;
        if !scaled_pixels_per_css_pixel.is_finite() || scaled_pixels_per_css_pixel <= 0.0 {
            return None;
        }
        let column_step = match surface {
            Some((width, _)) => f64::from(width) / scaled_pixels_per_css_pixel,
            None => viewport_width,
        };
        let row_step = match surface {
            Some((_, height)) => f64::from(height) / scaled_pixels_per_css_pixel,
            None => viewport_height,
        };
        if !column_step.is_finite()
            || !row_step.is_finite()
            || column_step <= 0.0
            || row_step <= 0.0
        {
            return None;
        }

        let columns = span_count(content_width, column_step)?;
        let rows = span_count(content_height, row_step)?;
        let tiles = columns * rows;
        if !tiles.is_finite() || tiles < 1.0 {
            return None;
        }
        if tiles <= MAX_FULL_PAGE_TILES as f64 {
            let plan = TilePlan {
                scale: clip_scale * shrink,
                pixels_per_css_pixel: scaled_pixels_per_css_pixel,
                viewport,
                content,
                columns: spans(content_width, column_step, scaled_pixels_per_css_pixel)?,
                rows: spans(content_height, row_step, scaled_pixels_per_css_pixel)?,
            };
            let (width, height) = plan.image_size();
            if width == 0
                || height == 0
                || width > MAX_FULL_PAGE_EDGE_PX
                || height > MAX_FULL_PAGE_EDGE_PX
                || u64::from(width) * u64::from(height) > MAX_FULL_PAGE_PIXELS
            {
                return None;
            }
            return Some(plan);
        }

        // Without a drawn surface the step is fixed by the viewport, so
        // shrinking the image cannot reduce the number of tiles. Deny rather
        // than return an unbounded plan; Orca returned the oversized plan in
        // this case because its caller only warned, which is not safe here.
        surface?;
        let next = shrink * (MAX_FULL_PAGE_TILES as f64 / tiles).sqrt() * 0.99;
        if !next.is_finite() || next <= 0.0 || next >= shrink {
            return None;
        }
        shrink = next;
    }
    None
}

/// Number of spans, as a float so a pathological page cannot overflow a
/// `usize` before it is rejected. Mirrors Orca's `spans` advance: one CSS
/// pixel of overlap, at least one CSS pixel per step.
fn span_count(total: f64, step: f64) -> Option<f64> {
    if !total.is_finite() || !step.is_finite() || total <= 0.0 || step <= 0.0 {
        return None;
    }
    let advance = (step.floor() - 1.0).max(1.0);
    if total <= advance + 1.0 {
        return Some(1.0);
    }
    let count = ((total - 1.0) / advance).ceil();
    (count.is_finite() && count >= 1.0).then_some(count)
}

/// Build the actual spans after `span_count` has bounded the count to at most
/// `MAX_FULL_PAGE_TILES` per axis. Each non-last span covers `advance + 1`
/// CSS pixels, overlapping the next by one; the destination pixel edges are
/// rounded from the same CSS positions, so adjacent spans meet exactly.
fn spans(total: f64, step: f64, pixels_per_css_pixel: f64) -> Option<Vec<TileSpan>> {
    let advance = (step.floor() - 1.0).max(1.0);
    let mut spans = Vec::new();
    let mut start = 0.0;
    loop {
        let length = (advance + 1.0).min(total - start);
        if !length.is_finite() || length <= 0.0 {
            return None;
        }
        let last = start + length >= total;
        let offset = pixel_edge(start, pixels_per_css_pixel)?;
        let end = if last { total } else { start + advance };
        let end = pixel_edge(end, pixels_per_css_pixel)?;
        let size = end.checked_sub(offset)?;
        // A zero-pixel tile cannot be painted or checked, so it is not a
        // usable full-page plan even if the arithmetic produced one.
        if size == 0 {
            return None;
        }
        spans.push(TileSpan {
            start,
            length,
            offset,
            size,
        });
        if last {
            break;
        }
        start += advance;
        if !start.is_finite() || start >= total || spans.len() > MAX_FULL_PAGE_TILES {
            return None;
        }
    }
    Some(spans)
}

fn pixel_edge(css: f64, pixels_per_css_pixel: f64) -> Option<u32> {
    let pixels = (css * pixels_per_css_pixel).round();
    if !pixels.is_finite() || pixels < 0.0 || pixels > f64::from(u32::MAX) {
        return None;
    }
    Some(pixels as u32)
}

/// Chromium rounds a clip's width/height in device pixels; a fractional
/// scale may land one pixel either side of `round(length * ppcp)`. Accept
/// that rounding, but not a tile too short to cover its destination and not
/// a tile from a different device scale (which differs by much more).
fn tile_size_ok(actual: u32, span: TileSpan, pixels_per_css_pixel: f64) -> bool {
    let Some(expected) = pixel_edge(span.length, pixels_per_css_pixel) else {
        return false;
    };
    actual > 0 && actual.abs_diff(expected) <= 1 && actual.saturating_add(1) >= span.size
}

/// A run in progress: validates tiles in row-major order and composes them.
///
/// This is the CAP-05 completion seam on our side. `finish` returns the RGBA
/// image only after every planned tile arrived, every ownership stamp still
/// matched, every byte cap held and every adjacent seam was compared
/// pixel-by-pixel. The parent still has to stage that image through the
/// existing private media store; a `FullPageImage` is not a file and has no
/// path.
pub(super) struct FullPageRun {
    plan: TilePlan,
    stamp: CaptureStamp,
    limits: Limits,
    started_ms: u64,
    canvas: Vec<u8>,
    width: u32,
    height: u32,
    column_overlaps: Vec<u32>,
    row_overlaps: Vec<u32>,
    bottom_edges: Vec<Option<EdgeStrip>>,
    left_edge: Option<EdgeStrip>,
    next_column: usize,
    next_row: usize,
    attempted_tiles: usize,
    received_tiles: usize,
    received_bytes: usize,
    seams_verified: usize,
    seams_expected: usize,
}

struct EdgeStrip {
    width: u32,
    height: u32,
    pixels: Vec<u8>,
}

/// A fully validated full-page image. There is deliberately no path, file
/// handle or public URL here: the parent's existing artifact/media store is
/// the only thing that can turn it into one.
///
/// Completion seam (CAP-05):
/// 1. The parent has already passed its existing Page/privacy/permission
///    checks and holds the tab's ownership lease. This module never repeats
///    or bypasses those checks.
/// 2. The parent decodes every delivered base64 PNG with its bounded decoder
///    and calls `push`. Header, declared/decoded size, stamp, order, byte
///    caps and pixel seams are checked before a tile reaches the canvas.
/// 3. `finish` returns this value only when every tile arrived and every
///    adjacent seam was compared. It is the first point at which the bytes
///    may be called complete.
/// 4. The parent encodes the RGBA through the existing image path, stages it
///    in the repo's existing private media store (owner-only fresh folder or
///    sibling `.partial`, owner-only file, byte count and dimensions checked
///    again, then an atomic rename) and returns that store's opaque typed
///    handle. Never a caller-supplied path, never a partial file, never a
///    second store.
/// 5. `attempted_tiles() == 0` before any tile means `not_executed`; a later
///    failure means bytes were attempted and the result is incomplete. Do
///    not publish either state. Expiry is `CaptureControl::now_ms` against
///    `Limits::deadline_ms`; cancellation is the same request token.
pub(super) struct FullPageImage {
    rgba: Vec<u8>,
    width: u32,
    height: u32,
    #[cfg(test)]
    stamp: CaptureStamp,
    #[cfg(test)]
    tiles: usize,
    #[cfg(test)]
    seams_verified: usize,
    #[cfg(test)]
    encoded_bytes: usize,
}

impl FullPageImage {
    pub(super) fn width(&self) -> u32 {
        self.width
    }

    pub(super) fn height(&self) -> u32 {
        self.height
    }

    #[cfg(test)]
    pub(super) fn rgba(&self) -> &[u8] {
        &self.rgba
    }

    pub(super) fn into_rgba(self) -> Vec<u8> {
        self.rgba
    }

    #[cfg(test)]
    pub(super) fn stamp(&self) -> CaptureStamp {
        self.stamp
    }

    #[cfg(test)]
    pub(super) fn tiles(&self) -> usize {
        self.tiles
    }

    #[cfg(test)]
    pub(super) fn seams_verified(&self) -> usize {
        self.seams_verified
    }

    /// Encoded PNG bytes accepted for this image, not the RGBA length.
    #[cfg(test)]
    pub(super) fn encoded_bytes(&self) -> usize {
        self.encoded_bytes
    }
}

impl FullPageRun {
    /// Start a run. `started_ms` and `CaptureControl::now_ms` must use the
    /// same monotonic clock. The image buffer is allocated here, bounded by
    /// `MAX_FULL_PAGE_PIXELS`, so an oversize page fails before any tile is
    /// copied.
    pub(super) fn new(
        plan: TilePlan,
        stamp: CaptureStamp,
        limits: Limits,
        started_ms: u64,
    ) -> Result<Self, CaptureError> {
        validate_stamp(stamp)?;
        if stamp.viewport != plan.viewport || stamp.content != plan.content {
            return Err(CaptureError::InvalidStamp);
        }
        let limits = limits.bounded();
        let columns = plan.columns.len();
        let rows = plan.rows.len();
        if columns == 0
            || rows == 0
            || columns.saturating_mul(rows) > MAX_FULL_PAGE_TILES
            || !plan.scale.is_finite()
            || plan.scale <= 0.0
            || !plan.pixels_per_css_pixel.is_finite()
            || plan.pixels_per_css_pixel <= 0.0
        {
            return Err(CaptureError::InvalidPlan);
        }

        let (width, height) = plan.image_size();
        if width == 0
            || height == 0
            || width > MAX_FULL_PAGE_EDGE_PX
            || height > MAX_FULL_PAGE_EDGE_PX
            || u64::from(width) * u64::from(height) > MAX_FULL_PAGE_PIXELS
        {
            return Err(CaptureError::TooManyPixels);
        }
        validate_spans(&plan.columns, width)?;
        validate_spans(&plan.rows, height)?;

        let column_overlaps =
            overlaps(&plan.columns, plan.pixels_per_css_pixel).ok_or(CaptureError::InvalidPlan)?;
        let row_overlaps =
            overlaps(&plan.rows, plan.pixels_per_css_pixel).ok_or(CaptureError::InvalidPlan)?;
        // Every adjacent pair is expected to be checked. An overlap that
        // rounds to zero cannot prove its seam from pixels, so `finish`
        // refuses it rather than treating the pair as satisfied.
        let seams_expected = columns
            .saturating_sub(1)
            .saturating_mul(rows)
            .saturating_add(rows.saturating_sub(1).saturating_mul(columns));

        let pixel_bytes = usize::try_from(u64::from(width) * u64::from(height) * 4)
            .map_err(|_| CaptureError::TooManyPixels)?;
        let mut canvas = Vec::new();
        canvas
            .try_reserve_exact(pixel_bytes)
            .map_err(|_| CaptureError::OutOfMemory)?;
        canvas.resize(pixel_bytes, 0);

        Ok(Self {
            plan,
            stamp,
            limits,
            started_ms,
            canvas,
            width,
            height,
            column_overlaps,
            row_overlaps,
            bottom_edges: (0..columns).map(|_| None).collect(),
            left_edge: None,
            next_column: 0,
            next_row: 0,
            attempted_tiles: 0,
            received_tiles: 0,
            received_bytes: 0,
            seams_verified: 0,
            seams_expected,
        })
    }

    /// Number of tile frames handed to `push`, including one rejected for a
    /// stale stamp, wrong order or bad bytes. Zero means the parent can
    /// report `not_executed`; any higher number with an error means bytes
    /// were attempted and the result is incomplete.
    #[cfg(test)]
    pub(super) fn attempted_tiles(&self) -> usize {
        self.attempted_tiles
    }

    /// Tiles accepted into the composition so far.
    #[cfg(test)]
    pub(super) fn received_tiles(&self) -> usize {
        self.received_tiles
    }

    /// Accepted encoded PNG bytes so far.
    #[cfg(test)]
    pub(super) fn received_bytes(&self) -> usize {
        self.received_bytes
    }

    /// Validate and place one tile. Tiles must arrive row-major, exactly once,
    /// with the same stamp as the plan. A failed tile poisons the run: do not
    /// continue it, and never finish it.
    pub(super) fn push(
        &mut self,
        frame: TileFrame<'_>,
        control: &CaptureControl,
    ) -> Result<(), CaptureError> {
        self.attempted_tiles = self.attempted_tiles.saturating_add(1);
        if control.cancelled {
            return Err(CaptureError::Cancelled);
        }
        if self.expired(control.now_ms) {
            return Err(CaptureError::Deadline);
        }
        if self.next_row >= self.plan.rows.len()
            || self.next_column >= self.plan.columns.len()
            || frame.column != self.next_column
            || frame.row != self.next_row
        {
            return Err(CaptureError::TileOutOfOrder);
        }
        if frame.stamp != self.stamp {
            return Err(CaptureError::StampChanged);
        }

        let column = self.plan.columns[self.next_column];
        let row = self.plan.rows[self.next_row];
        if !tile_size_ok(frame.width, column, self.plan.pixels_per_css_pixel)
            || !tile_size_ok(frame.height, row, self.plan.pixels_per_css_pixel)
        {
            return Err(CaptureError::WrongPngSize);
        }

        let (png_width, png_height) = png_size(frame.png).ok_or(CaptureError::NotPng)?;
        if png_width != frame.width || png_height != frame.height {
            return Err(CaptureError::WrongPngSize);
        }
        let expected_pixels = usize::try_from(
            u64::from(frame.width)
                .checked_mul(u64::from(frame.height))
                .and_then(|pixels| pixels.checked_mul(4))
                .ok_or(CaptureError::TooManyPixels)?,
        )
        .map_err(|_| CaptureError::TooManyPixels)?;
        if frame.rgba.len() != expected_pixels {
            return Err(CaptureError::WrongPixelBuffer);
        }
        if u64::from(frame.width) * u64::from(frame.height) > MAX_FULL_PAGE_PIXELS {
            return Err(CaptureError::TooManyPixels);
        }
        if frame.png.len() > self.limits.max_tile_bytes {
            return Err(CaptureError::TileTooLarge);
        }
        let total = self
            .received_bytes
            .checked_add(frame.png.len())
            .ok_or(CaptureError::TotalBytesTooLarge)?;
        if total > self.limits.max_total_bytes {
            return Err(CaptureError::TotalBytesTooLarge);
        }

        self.check_seams(&frame, column, row)?;
        self.copy_tile(&frame, column, row)?;
        self.remember_edges(&frame, column, row)?;

        self.received_tiles = self.received_tiles.saturating_add(1);
        self.received_bytes = total;
        self.next_column += 1;
        if self.next_column == self.plan.columns.len() {
            self.next_column = 0;
            self.left_edge = None;
            self.next_row += 1;
        }
        Ok(())
    }

    /// Complete the run. Fails unless every planned tile was accepted, every
    /// seam with at least one shared pixel was compared, and the request has
    /// not expired. The returned image has no path and is not an artifact.
    pub(super) fn finish(self, control: &CaptureControl) -> Result<FullPageImage, CaptureError> {
        if control.cancelled {
            return Err(CaptureError::Cancelled);
        }
        if self.expired(control.now_ms) {
            return Err(CaptureError::Deadline);
        }
        if self.received_tiles != self.plan.tiles() || self.next_row != self.plan.rows.len() {
            return Err(CaptureError::TileMissing);
        }
        if self.seams_verified != self.seams_expected {
            return Err(CaptureError::SeamUnverified);
        }
        Ok(FullPageImage {
            rgba: self.canvas,
            width: self.width,
            height: self.height,
            #[cfg(test)]
            stamp: self.stamp,
            #[cfg(test)]
            tiles: self.received_tiles,
            #[cfg(test)]
            seams_verified: self.seams_verified,
            #[cfg(test)]
            encoded_bytes: self.received_bytes,
        })
    }

    fn expired(&self, now_ms: u64) -> bool {
        let deadline = self.started_ms.saturating_add(self.limits.deadline_ms);
        now_ms >= deadline
    }

    fn check_seams(
        &mut self,
        frame: &TileFrame<'_>,
        column: TileSpan,
        row: TileSpan,
    ) -> Result<(), CaptureError> {
        if self.next_column > 0 {
            let overlap = self.column_overlaps[self.next_column - 1];
            if overlap > 0 {
                let left = self
                    .left_edge
                    .as_ref()
                    .ok_or(CaptureError::SeamUnverified)?;
                let width = overlap.min(left.width).min(frame.width);
                let height = row.size.min(left.height).min(frame.height);
                if width > 0
                    && height > 0
                    && !strips_prefix_match(
                        &left.pixels,
                        left.width,
                        frame.rgba,
                        frame.width,
                        width,
                        height,
                    )
                {
                    return Err(CaptureError::SeamMismatch);
                }
                if width > 0 && height > 0 {
                    self.seams_verified = self.seams_verified.saturating_add(1);
                }
            }
        }

        if self.next_row > 0 {
            let overlap = self.row_overlaps[self.next_row - 1];
            if overlap > 0 {
                let above = self.bottom_edges[self.next_column]
                    .as_ref()
                    .ok_or(CaptureError::SeamUnverified)?;
                let width = column.size.min(above.width).min(frame.width);
                let height = overlap.min(above.height).min(frame.height);
                if width > 0
                    && height > 0
                    && !strips_prefix_match(
                        &above.pixels,
                        above.width,
                        frame.rgba,
                        frame.width,
                        width,
                        height,
                    )
                {
                    return Err(CaptureError::SeamMismatch);
                }
                if width > 0 && height > 0 {
                    self.seams_verified = self.seams_verified.saturating_add(1);
                }
            }
        }
        Ok(())
    }

    fn copy_tile(
        &mut self,
        frame: &TileFrame<'_>,
        column: TileSpan,
        row: TileSpan,
    ) -> Result<(), CaptureError> {
        let copy_width = column.size.min(frame.width);
        let canvas_width = self.width as usize;
        let tile_width = frame.width as usize;
        for line in 0..row.size {
            let source_line = line.min(frame.height.saturating_sub(1)) as usize;
            let source_start = source_line
                .checked_mul(tile_width)
                .and_then(|pixel| pixel.checked_mul(4))
                .ok_or(CaptureError::WrongPixelBuffer)?;
            let target = ((row.offset + line) as usize)
                .checked_mul(canvas_width)
                .and_then(|pixel| pixel.checked_add(column.offset as usize))
                .and_then(|pixel| pixel.checked_mul(4))
                .ok_or(CaptureError::WrongPixelBuffer)?;
            let bytes = (copy_width as usize)
                .checked_mul(4)
                .ok_or(CaptureError::WrongPixelBuffer)?;
            let source_end = source_start
                .checked_add(bytes)
                .ok_or(CaptureError::WrongPixelBuffer)?;
            let target_end = target
                .checked_add(bytes)
                .ok_or(CaptureError::WrongPixelBuffer)?;
            let source = frame
                .rgba
                .get(source_start..source_end)
                .ok_or(CaptureError::WrongPixelBuffer)?;
            let destination = self
                .canvas
                .get_mut(target..target_end)
                .ok_or(CaptureError::WrongPixelBuffer)?;
            destination.copy_from_slice(source);
            // Orca repeats the last copied pixel when a tile is a pixel short.
            if copy_width < column.size {
                let last = source
                    .get(bytes.saturating_sub(4)..)
                    .ok_or(CaptureError::WrongPixelBuffer)?;
                for pixel in copy_width..column.size {
                    let at = target + (pixel as usize) * 4;
                    let destination = self
                        .canvas
                        .get_mut(at..at + 4)
                        .ok_or(CaptureError::WrongPixelBuffer)?;
                    destination.copy_from_slice(last);
                }
            }
        }
        Ok(())
    }

    fn remember_edges(
        &mut self,
        frame: &TileFrame<'_>,
        column: TileSpan,
        row: TileSpan,
    ) -> Result<(), CaptureError> {
        // The shared horizontal strip is the part of this tile beyond its
        // destination width, starting exactly at the next column's origin.
        // A short tile contributes fewer (or no) shared pixels; `finish`
        // refuses a seam that had no shared pixel at all.
        self.left_edge = match self.column_overlaps.get(self.next_column) {
            Some(overlap) if *overlap > 0 => {
                let width = (*overlap).min(frame.width.saturating_sub(column.size));
                if width == 0 {
                    None
                } else {
                    Some(EdgeStrip {
                        width,
                        height: row.size.min(frame.height),
                        pixels: strip(
                            frame.rgba,
                            frame.width,
                            column.size,
                            0,
                            width,
                            row.size.min(frame.height),
                        )
                        .ok_or(CaptureError::WrongPixelBuffer)?,
                    })
                }
            }
            _ => None,
        };

        // The shared vertical strip starts exactly at the next row's origin.
        if let Some(overlap) = self.row_overlaps.get(self.next_row) {
            let height = (*overlap).min(frame.height.saturating_sub(row.size));
            if height > 0 {
                let width = column.size.min(frame.width);
                self.bottom_edges[self.next_column] = Some(EdgeStrip {
                    width,
                    height,
                    pixels: strip(frame.rgba, frame.width, 0, row.size, width, height)
                        .ok_or(CaptureError::WrongPixelBuffer)?,
                });
            } else {
                self.bottom_edges[self.next_column] = None;
            }
        }
        Ok(())
    }
}

fn validate_stamp(stamp: CaptureStamp) -> Result<(), CaptureError> {
    let values = [
        stamp.viewport.0,
        stamp.viewport.1,
        stamp.content.0,
        stamp.content.1,
        stamp.scroll.0,
        stamp.scroll.1,
    ];
    if !values.iter().all(|value| value.is_finite())
        || stamp.viewport.0 <= 0.0
        || stamp.viewport.1 <= 0.0
        || stamp.content.0 <= 0.0
        || stamp.content.1 <= 0.0
    {
        return Err(CaptureError::InvalidStamp);
    }
    Ok(())
}

fn validate_spans(spans: &[TileSpan], image_size: u32) -> Result<(), CaptureError> {
    let mut left = 0u32;
    for span in spans {
        if !span.start.is_finite()
            || !span.length.is_finite()
            || span.start < 0.0
            || span.length <= 0.0
            || span.offset != left
            || span.size == 0
        {
            return Err(CaptureError::InvalidPlan);
        }
        left = left
            .checked_add(span.size)
            .ok_or(CaptureError::InvalidPlan)?;
    }
    if left != image_size {
        return Err(CaptureError::InvalidPlan);
    }
    Ok(())
}

fn overlaps(spans: &[TileSpan], pixels_per_css_pixel: f64) -> Option<Vec<u32>> {
    let mut overlaps = Vec::with_capacity(spans.len().saturating_sub(1));
    for pair in spans.windows(2) {
        let left_end = pixel_edge(pair[0].start + pair[0].length, pixels_per_css_pixel)?;
        let right_start = pixel_edge(pair[1].start, pixels_per_css_pixel)?;
        overlaps.push(left_end.saturating_sub(right_start));
    }
    Some(overlaps)
}

/// The signature and IHDR checks only prove the tile's declared shape, not
/// that it was painted. `FullPageRun` pairs this with the decoded RGBA,
/// ownership stamp and pixel seams.
fn png_size(png: &[u8]) -> Option<(u32, u32)> {
    if png.len() < 33 || &png[0..8] != b"\x89PNG\r\n\x1a\n" {
        return None;
    }
    if u32::from_be_bytes(png[8..12].try_into().ok()?) != 13
        || &png[12..16] != b"IHDR"
        || png[24] != 8
        || png[26] != 0
        || png[27] != 0
        || png[28] > 1
    {
        return None;
    }
    let width = u32::from_be_bytes(png[16..20].try_into().ok()?);
    let height = u32::from_be_bytes(png[20..24].try_into().ok()?);
    (width > 0 && height > 0).then_some((width, height))
}

/// A rectangle of 8-bit RGBA pixels, used only for small seam strips.
fn strip(
    pixels: &[u8],
    image_width: u32,
    x: u32,
    y: u32,
    width: u32,
    height: u32,
) -> Option<Vec<u8>> {
    if width == 0 || height == 0 {
        return Some(Vec::new());
    }
    let row_bytes = (width as usize).checked_mul(4)?;
    let total = row_bytes.checked_mul(height as usize)?;
    let mut out = Vec::new();
    out.try_reserve_exact(total).ok()?;
    for line in 0..height {
        let source_y = y.checked_add(line)?;
        let start = (source_y as usize)
            .checked_mul(image_width as usize)?
            .checked_add(x as usize)?
            .checked_mul(4)?;
        let end = start.checked_add(row_bytes)?;
        out.extend_from_slice(pixels.get(start..end)?);
    }
    Some(out)
}

/// Compare the top-left `width` x `height` pixels of two differently wide
/// RGBA buffers. Both sides are already bounds-checked by `strip`; this is
/// only used for seam strips.
fn strips_prefix_match(
    left: &[u8],
    left_width: u32,
    right: &[u8],
    right_width: u32,
    width: u32,
    height: u32,
) -> bool {
    if width == 0 || height == 0 {
        return false;
    }
    let Some(row_bytes) = (width as usize).checked_mul(4) else {
        return false;
    };
    let Some(left_stride) = (left_width as usize).checked_mul(4) else {
        return false;
    };
    let Some(right_stride) = (right_width as usize).checked_mul(4) else {
        return false;
    };
    for line in 0..height as usize {
        let Some(left_start) = line.checked_mul(left_stride) else {
            return false;
        };
        let Some(right_start) = line.checked_mul(right_stride) else {
            return false;
        };
        let Some(left_row) = left.get(left_start..left_start.saturating_add(row_bytes)) else {
            return false;
        };
        let Some(right_row) = right.get(right_start..right_start.saturating_add(row_bytes)) else {
            return false;
        };
        if left_row != right_row {
            return false;
        }
    }
    true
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

    fn assert_contiguous(spans: &[TileSpan], image_size: u32) {
        assert!(!spans.is_empty());
        assert_eq!(spans[0].offset, 0);
        let mut left = 0;
        for span in spans {
            assert!(span.size > 0, "a tile must contribute pixels: {span:?}");
            assert_eq!(span.offset, left);
            left += span.size;
        }
        assert_eq!(left, image_size);
    }

    fn stamp() -> CaptureStamp {
        CaptureStamp {
            tab: 7,
            document: 11,
            frame: 13,
            viewport: (100.0, 100.0),
            content: (199.0, 199.0),
            scroll: (0.0, 0.0),
        }
    }

    fn control(now_ms: u64) -> CaptureControl {
        CaptureControl {
            cancelled: false,
            now_ms,
        }
    }

    fn grid(width: u32, height: u32) -> Vec<u8> {
        let mut pixels = Vec::with_capacity((width * height * 4) as usize);
        for y in 0..height {
            for x in 0..width {
                pixels.push((x % 251) as u8);
                pixels.push((y % 251) as u8);
                pixels.push(((x * 7 + y * 13) % 251) as u8);
                pixels.push(255);
            }
        }
        pixels
    }

    fn crop(pixels: &[u8], image_width: u32, x: u32, y: u32, width: u32, height: u32) -> Vec<u8> {
        strip(pixels, image_width, x, y, width, height).unwrap()
    }

    fn png_header(width: u32, height: u32) -> Vec<u8> {
        let mut png = Vec::new();
        png.extend_from_slice(b"\x89PNG\r\n\x1a\n");
        png.extend_from_slice(&13u32.to_be_bytes());
        png.extend_from_slice(b"IHDR");
        png.extend_from_slice(&width.to_be_bytes());
        png.extend_from_slice(&height.to_be_bytes());
        png.extend_from_slice(&[8, 6, 0, 0, 0]);
        png.extend_from_slice(&[0, 0, 0, 0]);
        png
    }

    fn tile<'a>(
        column: usize,
        row: usize,
        png: &'a [u8],
        rgba: &'a [u8],
        width: u32,
        height: u32,
        stamp: CaptureStamp,
    ) -> TileFrame<'a> {
        TileFrame {
            column,
            row,
            png,
            rgba,
            width,
            height,
            stamp,
        }
    }

    fn page() -> (Vec<u8>, TilePlan, CaptureStamp) {
        let pixels = grid(199, 199);
        let plan = plan_full_page_tiles((100.0, 100.0), (199.0, 199.0), Some((100, 100)), 1.0, 1.0)
            .expect("a 2x2 plan");
        assert_eq!(plan.columns.len(), 2);
        assert_eq!(plan.rows.len(), 2);
        (pixels, plan, stamp())
    }

    fn frames<'a>(
        page: &'a [u8],
        page_width: u32,
        plan: &TilePlan,
        pngs: &'a [Vec<u8>],
        stamp: CaptureStamp,
    ) -> Vec<TileFrame<'a>> {
        let ppcp = plan.pixels_per_css_pixel;
        let mut out = Vec::new();
        for (row_index, row) in plan.rows.iter().enumerate() {
            for (column_index, column) in plan.columns.iter().enumerate() {
                let x = pixel_edge(column.start, ppcp).unwrap();
                let y = pixel_edge(row.start, ppcp).unwrap();
                let width = pixel_edge(column.length, ppcp).unwrap();
                let height = pixel_edge(row.length, ppcp).unwrap();
                let rgba = crop(page, page_width, x, y, width, height);
                out.push(TileFrame {
                    column: column_index,
                    row: row_index,
                    png: &pngs[row_index * plan.columns.len() + column_index],
                    rgba: Box::leak(rgba.into_boxed_slice()),
                    width,
                    height,
                    stamp,
                });
            }
        }
        out
    }

    #[test]
    fn no_clip_is_the_archived_planner_full_viewport() {
        let plan = plan_full_page_tiles(
            (1280.0, 800.0),
            (1280.0, 800.0),
            Some((1280, 800)),
            1.0,
            1.0,
        )
        .expect("one tile");
        assert_eq!(plan.tiles(), 1);
        assert_eq!(plan.image_size(), (1280, 800));
        assert_eq!(
            plan.columns[0],
            TileSpan {
                start: 0.0,
                length: 1280.0,
                offset: 0,
                size: 1280,
            }
        );
        assert_eq!(
            plan.rows[0],
            TileSpan {
                start: 0.0,
                length: 800.0,
                offset: 0,
                size: 800,
            }
        );
    }

    #[test]
    fn no_surface_uses_viewport_sized_tiles() {
        let plan = plan_full_page_tiles((1000.0, 900.0), (2500.0, 900.0), None, 1.0, 1.0)
            .expect("three viewport-sized columns");
        assert_eq!(plan.columns.len(), 3);
        assert_eq!(plan.rows.len(), 1);
        assert_eq!(plan.tiles(), 3);
        assert_eq!(plan.image_size(), (2500, 900));
        assert_contiguous(&plan.columns, 2500);
        assert_contiguous(&plan.rows, 900);
    }

    #[test]
    fn tile_spans_match_orca_and_stitch_without_gaps() {
        let plan = plan_full_page_tiles(
            (1280.0, 800.0),
            (2560.0, 1600.0),
            Some((2560, 1600)),
            2.0,
            1.0,
        )
        .expect("tiles");
        assert_eq!(plan.scale, 1.0);
        assert_eq!(plan.tiles(), 9);
        assert_eq!(plan.image_size(), (5120, 3200));
        assert_eq!(
            plan.columns
                .iter()
                .map(|span| (span.start, span.length, span.offset, span.size))
                .collect::<Vec<_>>(),
            vec![
                (0.0, 1280.0, 0, 2558),
                (1279.0, 1280.0, 2558, 2558),
                (2558.0, 2.0, 5116, 4),
            ]
        );
        assert_eq!(
            plan.rows
                .iter()
                .map(|span| (span.start, span.length, span.offset, span.size))
                .collect::<Vec<_>>(),
            vec![
                (0.0, 800.0, 0, 1598),
                (799.0, 800.0, 1598, 1598),
                (1598.0, 2.0, 3196, 4),
            ]
        );
        assert_contiguous(&plan.columns, 5120);
        assert_contiguous(&plan.rows, 3200);
    }

    #[test]
    fn fractional_scale_edges_sum_to_the_rounded_image() {
        let plan = plan_full_page_tiles((100.0, 50.0), (100.5, 50.25), Some((60, 40)), 1.5, 1.0)
            .expect("tiles");
        let (width, height) = plan.image_size();
        assert_eq!(width, (100.5_f64 * 1.5).round() as u32);
        assert_eq!(height, (50.25_f64 * 1.5).round() as u32);
        assert_contiguous(&plan.columns, width);
        assert_contiguous(&plan.rows, height);
        for pair in plan.columns.windows(2) {
            assert_eq!(pair[0].offset + pair[0].size, pair[1].offset);
        }
        for pair in plan.rows.windows(2) {
            assert_eq!(pair[0].offset + pair[0].size, pair[1].offset);
        }
    }

    #[test]
    fn the_planner_shrinks_to_the_pixel_budget() {
        let plan = plan_full_page_tiles(
            (1000.0, 1000.0),
            (10_000.0, 10_000.0),
            Some((1000, 1000)),
            1.0,
            1.0,
        )
        .expect("a bounded plan");
        let (width, height) = plan.image_size();
        assert!(plan.scale < 1.0, "the 100 MP page must shrink");
        assert!(plan.tiles() <= MAX_FULL_PAGE_TILES);
        assert!(width <= MAX_FULL_PAGE_EDGE_PX);
        assert!(height <= MAX_FULL_PAGE_EDGE_PX);
        assert!(u64::from(width) * u64::from(height) <= MAX_FULL_PAGE_PIXELS);
        assert_contiguous(&plan.columns, width);
        assert_contiguous(&plan.rows, height);
    }

    #[test]
    fn the_planner_shrinks_to_the_tile_budget_with_a_surface() {
        let plan = plan_full_page_tiles(
            (1000.0, 1000.0),
            (100_000.0, 1000.0),
            Some((1000, 1000)),
            1.0,
            1.0,
        )
        .expect("a bounded plan");
        assert!(plan.scale < 1.0);
        assert!(
            plan.tiles() <= MAX_FULL_PAGE_TILES,
            "{} tiles exceed the budget",
            plan.tiles()
        );
        let (width, height) = plan.image_size();
        assert!(width <= MAX_FULL_PAGE_EDGE_PX);
        assert!(height <= MAX_FULL_PAGE_EDGE_PX);
        assert!(u64::from(width) * u64::from(height) <= MAX_FULL_PAGE_PIXELS);
    }

    #[test]
    fn a_long_narrow_page_respects_the_edge_budget() {
        let plan = plan_full_page_tiles(
            (1000.0, 1000.0),
            (100_000.0, 10.0),
            Some((1000, 1000)),
            1.0,
            1.0,
        )
        .expect("a bounded plan");
        let (width, height) = plan.image_size();
        assert!(width <= MAX_FULL_PAGE_EDGE_PX, "width {width}");
        assert!(height <= MAX_FULL_PAGE_EDGE_PX, "height {height}");
        assert!(plan.tiles() <= MAX_FULL_PAGE_TILES);
    }

    #[test]
    fn no_surface_denies_an_unbounded_tile_count() {
        assert_eq!(
            plan_full_page_tiles((1000.0, 1000.0), (100_000.0, 1000.0), None, 1.0, 1.0,),
            None
        );
    }

    #[test]
    fn base_clip_scale_is_preserved() {
        let plan = plan_full_page_tiles(
            (1280.0, 800.0),
            (1280.0, 800.0),
            Some((2560, 1600)),
            2.0,
            0.5,
        )
        .expect("a plan");
        assert_close(plan.scale, 0.5);
    }

    #[test]
    fn invalid_planner_inputs_are_denied() {
        for viewport in [
            (f64::NAN, 100.0),
            (100.0, f64::NAN),
            (0.0, 100.0),
            (100.0, 0.0),
            (-1.0, 100.0),
        ] {
            assert_eq!(
                plan_full_page_tiles(viewport, (100.0, 100.0), Some((100, 100)), 1.0, 1.0),
                None
            );
        }
        for content in [
            (f64::NAN, 100.0),
            (100.0, f64::NAN),
            (0.0, 100.0),
            (100.0, 0.0),
            (f64::INFINITY, 100.0),
        ] {
            assert_eq!(
                plan_full_page_tiles((100.0, 100.0), content, Some((100, 100)), 1.0, 1.0),
                None
            );
        }
        for density in [f64::NAN, f64::INFINITY, 0.0, -1.0] {
            assert_eq!(
                plan_full_page_tiles(
                    (100.0, 100.0),
                    (100.0, 100.0),
                    Some((100, 100)),
                    density,
                    1.0,
                ),
                None
            );
        }
        for scale in [f64::NAN, f64::INFINITY, 0.0, -1.0] {
            assert_eq!(
                plan_full_page_tiles((100.0, 100.0), (100.0, 100.0), Some((100, 100)), 1.0, scale,),
                None
            );
        }
        for surface in [Some((0, 100)), Some((100, 0))] {
            assert_eq!(
                plan_full_page_tiles((100.0, 100.0), (100.0, 100.0), surface, 1.0, 1.0),
                None
            );
        }
        assert!(plan_full_page_tiles(
            (100.0, 100.0),
            (100.0, 100.0),
            Some((u32::MAX, u32::MAX)),
            1.0,
            1.0,
        )
        .is_some());
    }

    #[test]
    fn a_pixel_grid_page_composes_without_a_seam() {
        let (pixels, plan, stamp) = page();
        let mut pngs = Vec::new();
        for row in &plan.rows {
            for column in &plan.columns {
                pngs.push(png_header(column.length as u32, row.length as u32));
            }
        }
        let mut run = FullPageRun::new(plan.clone(), stamp, Limits::default(), 1_000).unwrap();
        for frame in frames(&pixels, 199, &plan, &pngs, stamp) {
            run.push(frame, &control(1_000)).unwrap();
        }
        let image = run.finish(&control(1_000)).unwrap();
        assert_eq!((image.width(), image.height()), (199, 199));
        assert_eq!(image.rgba(), &pixels[..]);
        assert_eq!(image.tiles(), 4);
        assert_eq!(image.seams_verified(), 4);
        assert_eq!(image.stamp(), stamp);
        assert_eq!(
            image.encoded_bytes(),
            pngs.iter().map(Vec::len).sum::<usize>()
        );
        assert_eq!(image.into_rgba(), pixels);
    }

    #[test]
    fn a_two_x_four_by_four_grid_composes_with_its_tiny_last_tile() {
        let plan = plan_full_page_tiles((100.0, 100.0), (149.0, 149.0), Some((100, 100)), 2.0, 1.0)
            .expect("a 4x4 plan");
        assert_eq!(plan.columns.len(), 4);
        assert_eq!(plan.rows.len(), 4);
        let (width, height) = plan.image_size();
        assert_eq!((width, height), (298, 298));
        let page = grid(width, height);
        let pngs: Vec<_> = plan
            .rows
            .iter()
            .flat_map(|row| {
                plan.columns.iter().map(move |column| {
                    png_header(
                        pixel_edge(column.length, plan.pixels_per_css_pixel).unwrap(),
                        pixel_edge(row.length, plan.pixels_per_css_pixel).unwrap(),
                    )
                })
            })
            .collect();
        let stamp = CaptureStamp {
            viewport: (100.0, 100.0),
            content: (149.0, 149.0),
            ..stamp()
        };
        let mut run = FullPageRun::new(plan.clone(), stamp, Limits::default(), 1_000).unwrap();
        for frame in frames(&page, width, &plan, &pngs, stamp) {
            run.push(frame, &control(1_000)).unwrap();
        }
        let image = run.finish(&control(1_000)).unwrap();
        assert_eq!(image.rgba(), &page[..]);
        assert_eq!(image.tiles(), 16);
        assert_eq!(image.seams_verified(), 24);
    }

    #[test]
    fn a_wrong_ownership_stamp_is_rejected_at_every_tile() {
        let (pixels, plan, stamp) = page();
        let pngs: Vec<_> = plan
            .rows
            .iter()
            .flat_map(|row| {
                plan.columns
                    .iter()
                    .map(move |column| png_header(column.length as u32, row.length as u32))
            })
            .collect();
        let mut run = FullPageRun::new(plan.clone(), stamp, Limits::default(), 1_000).unwrap();
        let frames = frames(&pixels, 199, &plan, &pngs, stamp);
        let changed = CaptureStamp {
            scroll: (0.0, 1.0),
            ..stamp
        };
        let mut first = frames[0];
        first.stamp = changed;
        assert_eq!(
            run.push(first, &control(1_000)),
            Err(CaptureError::StampChanged)
        );
        assert_eq!(run.attempted_tiles(), 1);
    }

    #[test]
    fn tiles_must_arrive_in_frame_order() {
        let (pixels, plan, stamp) = page();
        let pngs: Vec<_> = plan
            .rows
            .iter()
            .flat_map(|row| {
                plan.columns
                    .iter()
                    .map(move |column| png_header(column.length as u32, row.length as u32))
            })
            .collect();
        let frames = frames(&pixels, 199, &plan, &pngs, stamp);
        let mut run = FullPageRun::new(plan.clone(), stamp, Limits::default(), 1_000).unwrap();
        assert_eq!(
            run.push(frames[1], &control(1_000)),
            Err(CaptureError::TileOutOfOrder)
        );
        assert_eq!(run.attempted_tiles(), 1);
    }

    #[test]
    fn duplicate_content_at_a_tile_position_fails_the_seam() {
        let (pixels, plan, stamp) = page();
        let pngs: Vec<_> = plan
            .rows
            .iter()
            .flat_map(|row| {
                plan.columns
                    .iter()
                    .map(move |column| png_header(column.length as u32, row.length as u32))
            })
            .collect();
        let frames = frames(&pixels, 199, &plan, &pngs, stamp);
        let mut run = FullPageRun::new(plan.clone(), stamp, Limits::default(), 1_000).unwrap();
        run.push(frames[0], &control(1_000)).unwrap();
        // The second tile is the first tile's content again: same size and
        // PNG header, but its left edge is not the page's x=99..100.
        let duplicate = TileFrame {
            column: 1,
            row: 0,
            png: frames[1].png,
            rgba: frames[0].rgba,
            width: frames[0].width,
            height: frames[0].height,
            stamp,
        };
        assert_eq!(
            run.push(duplicate, &control(1_000)),
            Err(CaptureError::SeamMismatch)
        );
    }

    #[test]
    fn a_one_pixel_seam_change_fails_even_with_the_same_size_and_stamp() {
        let (pixels, plan, stamp) = page();
        let pngs: Vec<_> = plan
            .rows
            .iter()
            .flat_map(|row| {
                plan.columns
                    .iter()
                    .map(move |column| png_header(column.length as u32, row.length as u32))
            })
            .collect();
        let frames = frames(&pixels, 199, &plan, &pngs, stamp);
        let mut run = FullPageRun::new(plan.clone(), stamp, Limits::default(), 1_000).unwrap();
        run.push(frames[0], &control(1_000)).unwrap();
        let mut rgba = frames[1].rgba.to_vec();
        rgba[0] ^= 0xff; // its first pixel is the shared seam
        let bad = TileFrame {
            rgba: &rgba,
            ..frames[1]
        };
        assert_eq!(
            run.push(bad, &control(1_000)),
            Err(CaptureError::SeamMismatch)
        );
    }

    #[test]
    fn device_scale_must_match_the_planned_image_size() {
        let (_, plan, stamp) = page();
        let png = png_header(200, 100);
        let rgba = grid(200, 100);
        let mut run = FullPageRun::new(plan, stamp, Limits::default(), 1_000).unwrap();
        let frame = tile(0, 0, &png, &rgba, 200, 100, stamp);
        assert_eq!(
            run.push(frame, &control(1_000)),
            Err(CaptureError::WrongPngSize)
        );
    }

    #[test]
    fn a_one_pixel_rounding_short_tile_is_composed_and_seam_checked() {
        let (pixels, plan, stamp) = page();
        let pngs: Vec<_> = plan
            .rows
            .iter()
            .flat_map(|row| {
                plan.columns
                    .iter()
                    .map(move |column| png_header(column.length as u32, row.length as u32))
            })
            .collect();
        let frames = frames(&pixels, 199, &plan, &pngs, stamp);
        let mut run = FullPageRun::new(plan.clone(), stamp, Limits::default(), 1_000).unwrap();
        run.push(frames[0], &control(1_000)).unwrap();

        // The second column's last device pixel rounds away at a fractional
        // scale. Orca's stitch repeats the last source pixel; the shared left
        // seam is still a real pixel and must match.
        let short_rgba = crop(&pixels, 199, 99, 0, 99, 100);
        let short_png = png_header(99, 100);
        run.push(
            tile(1, 0, &short_png, &short_rgba, 99, 100, stamp),
            &control(1_000),
        )
        .unwrap();
        run.push(frames[2], &control(1_000)).unwrap();
        run.push(frames[3], &control(1_000)).unwrap();
        let image = run.finish(&control(1_000)).unwrap();
        assert_eq!(image.seams_verified(), 4);
        let pixel = |x: u32, y: u32| {
            let at = ((y * 199 + x) * 4) as usize;
            &image.rgba()[at..at + 4]
        };
        assert_eq!(pixel(198, 0), {
            let at = 98 * 4;
            &short_rgba[at..at + 4]
        });
        assert_ne!(pixel(198, 0), {
            let at = 198 * 4;
            &pixels[at..at + 4]
        });
    }

    #[test]
    fn a_tile_more_than_one_pixel_short_is_refused() {
        let (_, plan, stamp) = page();
        let png = png_header(98, 100);
        let rgba = grid(98, 100);
        let mut run = FullPageRun::new(plan, stamp, Limits::default(), 1_000).unwrap();
        let frame = tile(0, 0, &png, &rgba, 98, 100, stamp);
        assert_eq!(
            run.push(frame, &control(1_000)),
            Err(CaptureError::WrongPngSize)
        );
    }

    #[test]
    fn the_plan_and_stamp_must_come_from_the_same_measurement() {
        let (_, plan, stamp) = page();
        for changed in [
            CaptureStamp {
                viewport: (101.0, 100.0),
                ..stamp
            },
            CaptureStamp {
                content: (200.0, 199.0),
                ..stamp
            },
        ] {
            assert_eq!(
                FullPageRun::new(plan.clone(), changed, Limits::default(), 1_000).err(),
                Some(CaptureError::InvalidStamp)
            );
        }
    }

    #[test]
    fn a_scrolled_or_resized_viewport_cannot_be_composed() {
        let (_, plan, stamp) = page();
        let changed = CaptureStamp {
            viewport: (101.0, 100.0),
            ..stamp
        };
        let mut run = FullPageRun::new(plan, stamp, Limits::default(), 1_000).unwrap();
        let png = png_header(100, 100);
        let rgba = grid(100, 100);
        let frame = tile(0, 0, &png, &rgba, 100, 100, changed);
        assert_eq!(
            run.push(frame, &control(1_000)),
            Err(CaptureError::StampChanged)
        );
    }

    #[test]
    fn a_non_png_or_zip_tile_is_refused_before_composition() {
        let (_, plan, stamp) = page();
        let mut run = FullPageRun::new(plan, stamp, Limits::default(), 1_000).unwrap();
        for png in [
            b"not a png".as_slice(),
            b"PK\x03\x04 an archive, not an image".as_slice(),
            b"\x89PNG\r\n\x1a\n".as_slice(),
        ] {
            let rgba = grid(100, 100);
            let frame = tile(0, 0, png, &rgba, 100, 100, stamp);
            assert_eq!(run.push(frame, &control(1_000)), Err(CaptureError::NotPng));
        }
        // A delivered tile that fails validation is not `not_executed`: the
        // parent has bytes it must not publish.
        assert_eq!(run.attempted_tiles(), 3);
        assert_eq!(run.received_tiles(), 0);
    }

    #[test]
    fn a_png_header_must_match_the_declared_and_decoded_size() {
        let (_, plan, stamp) = page();
        let mut run = FullPageRun::new(plan, stamp, Limits::default(), 1_000).unwrap();
        let rgba = grid(100, 100);
        let wrong_header = png_header(99, 100);
        assert_eq!(
            run.push(
                tile(0, 0, &wrong_header, &rgba, 100, 100, stamp),
                &control(1_000)
            ),
            Err(CaptureError::WrongPngSize)
        );
        let png = png_header(100, 100);
        assert_eq!(
            run.push(
                tile(0, 0, &png, &rgba[..rgba.len() - 4], 100, 100, stamp),
                &control(1_000)
            ),
            Err(CaptureError::WrongPixelBuffer)
        );
    }

    #[test]
    fn encoded_tile_and_total_byte_limits_are_enforced() {
        let (pixels, plan, stamp) = page();
        let pngs: Vec<_> = plan
            .rows
            .iter()
            .flat_map(|row| {
                plan.columns
                    .iter()
                    .map(move |column| png_header(column.length as u32, row.length as u32))
            })
            .collect();
        let frames = frames(&pixels, 199, &plan, &pngs, stamp);

        let mut tile_limited = FullPageRun::new(
            plan.clone(),
            stamp,
            Limits {
                max_tile_bytes: 16,
                ..Limits::default()
            },
            1_000,
        )
        .unwrap();
        assert_eq!(
            tile_limited.push(frames[0], &control(1_000)),
            Err(CaptureError::TileTooLarge)
        );

        let mut total_limited = FullPageRun::new(
            plan,
            stamp,
            Limits {
                max_tile_bytes: 100,
                max_total_bytes: 40,
                ..Limits::default()
            },
            1_000,
        )
        .unwrap();
        total_limited.push(frames[0], &control(1_000)).unwrap();
        assert_eq!(total_limited.received_tiles(), 1);
        assert_eq!(total_limited.received_bytes(), frames[0].png.len());
        assert_eq!(
            total_limited.push(frames[1], &control(1_000)),
            Err(CaptureError::TotalBytesTooLarge)
        );
    }

    #[test]
    fn a_late_cancellation_leaves_bytes_attempted() {
        let (pixels, plan, stamp) = page();
        let pngs: Vec<_> = plan
            .rows
            .iter()
            .flat_map(|row| {
                plan.columns
                    .iter()
                    .map(move |column| png_header(column.length as u32, row.length as u32))
            })
            .collect();
        let frames = frames(&pixels, 199, &plan, &pngs, stamp);
        let mut run = FullPageRun::new(plan, stamp, Limits::default(), 1_000).unwrap();
        run.push(frames[0], &control(1_000)).unwrap();
        assert_eq!(run.attempted_tiles(), 1);
        assert_eq!(
            run.push(
                frames[1],
                &CaptureControl {
                    cancelled: true,
                    now_ms: 1_000,
                }
            ),
            Err(CaptureError::Cancelled)
        );
        // One tile was accepted before the cancel and a second frame arrived:
        // the result is incomplete, not `not_executed`, and must not be
        // published.
        assert_eq!(run.attempted_tiles(), 2);
        assert_eq!(run.received_tiles(), 1);
    }

    #[test]
    fn cancellation_and_the_deadline_stop_a_run() {
        let (_, plan, stamp) = page();
        let mut run = FullPageRun::new(plan.clone(), stamp, Limits::default(), 1_000).unwrap();
        assert_eq!(run.attempted_tiles(), 0, "nothing captured yet");
        let png = png_header(100, 100);
        let rgba = grid(100, 100);
        let frame = tile(0, 0, &png, &rgba, 100, 100, stamp);
        assert_eq!(
            run.push(
                frame,
                &CaptureControl {
                    cancelled: true,
                    now_ms: 1_000,
                }
            ),
            Err(CaptureError::Cancelled)
        );
        // A frame was handed over even though the request was already
        // cancelled, so this is an incomplete attempt rather than nothing.
        assert_eq!(run.attempted_tiles(), 1);

        let mut expired = FullPageRun::new(plan, stamp, Limits::default(), 1_000).unwrap();
        assert_eq!(
            expired.push(frame, &control(1_000 + FULL_PAGE_DEADLINE_MS)),
            Err(CaptureError::Deadline)
        );
    }

    #[test]
    fn finishing_early_is_incomplete() {
        let (pixels, plan, stamp) = page();
        let pngs: Vec<_> = plan
            .rows
            .iter()
            .flat_map(|row| {
                plan.columns
                    .iter()
                    .map(move |column| png_header(column.length as u32, row.length as u32))
            })
            .collect();
        let frames = frames(&pixels, 199, &plan, &pngs, stamp);

        let mut missing = FullPageRun::new(plan.clone(), stamp, Limits::default(), 1_000).unwrap();
        missing.push(frames[0], &control(1_000)).unwrap();
        assert_eq!(
            missing.finish(&control(1_000)).err(),
            Some(CaptureError::TileMissing)
        );
    }

    #[test]
    fn a_seam_that_rounds_to_zero_pixels_cannot_be_reported_verified() {
        // A very small planned scale makes the one-CSS-pixel overlap round
        // away. Every tile can still arrive with the right size and stamp,
        // but no shared pixel exists to prove the seam, so finish refuses.
        let plan = plan_full_page_tiles((10.0, 10.0), (201.0, 201.0), Some((10, 10)), 0.06, 1.0)
            .expect("a geometrically valid plan");
        assert_eq!(plan.columns.len(), 2);
        assert_eq!(plan.rows.len(), 2);
        let stamp = CaptureStamp {
            viewport: (10.0, 10.0),
            content: (201.0, 201.0),
            ..stamp()
        };
        let mut run = FullPageRun::new(plan.clone(), stamp, Limits::default(), 1_000).unwrap();
        for row_index in 0..plan.rows.len() {
            for column_index in 0..plan.columns.len() {
                let column = plan.columns[column_index];
                let row = plan.rows[row_index];
                let width = pixel_edge(column.length, plan.pixels_per_css_pixel).unwrap();
                let height = pixel_edge(row.length, plan.pixels_per_css_pixel).unwrap();
                let rgba = vec![0u8; (width * height * 4) as usize];
                let png = png_header(width, height);
                let frame = tile(column_index, row_index, &png, &rgba, width, height, stamp);
                run.push(frame, &control(1_000)).unwrap();
            }
        }
        assert_eq!(run.seams_verified, 0);
        assert_eq!(
            run.finish(&control(1_000)).err(),
            Some(CaptureError::SeamUnverified)
        );
    }

    #[test]
    fn composition_repeats_a_short_tile_as_orca_does() {
        let (_, plan, stamp) = page();
        let mut run = FullPageRun::new(plan, stamp, Limits::default(), 1_000).unwrap();
        // The copy helper keeps Orca's fallback for a tile a pixel short even
        // though `push` rejects such a tile before this point: the fallback
        // repeats the last source pixel across the planned destination.
        let rgba = grid(99, 100);
        let frame = TileFrame {
            column: 0,
            row: 0,
            png: &[],
            rgba: &rgba,
            width: 99,
            height: 100,
            stamp,
        };
        let span = TileSpan {
            start: 0.0,
            length: 100.0,
            offset: 0,
            size: 100,
        };
        run.copy_tile(&frame, span, span).unwrap();
        for y in 0..100usize {
            let destination = y * 199 * 4 + 99 * 4;
            let source = (y * 99 + 98) * 4;
            assert_eq!(
                &run.canvas[destination..destination + 4],
                &rgba[source..source + 4]
            );
        }
    }
}

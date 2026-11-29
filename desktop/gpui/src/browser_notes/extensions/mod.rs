//! Page-annotation extensions kept beside the existing page-note workflow.
//!
//! The picker stays the live owner of selection and ink. This module mirrors
//! the source-backed model for explicit export and for the parent handoff
//! when more drawing detail has to travel from CEF to GPUI. It deliberately
//! does not change `PageNote`, drafts, composer or history.
//!
//! T3 Code: PickPreload.ts, AnnotationKeyboard.ts and PreviewView.tsx at
//! c2fcbd79523e0731a6d0ed354c3ec1e36713bb88 (MIT,
//! docs/third-party/t3-code-MIT.txt).
//! Orca: markup-drawing-model.ts, markup-gesture.ts, markup-shape-hit-test.ts,
//! markup-shape-render.ts, palette-placement.ts and the annotate delivery
//! sources at 1d0435cbba5ac4665fe71b2db2e3486fb2920005 (MIT, ORCA-MIT.txt).

mod model;

pub(crate) use model::{
    color_name, display_target, AnnotationExport, TargetKind, Tool, COLORS, FONT_SIZES, WIDTHS,
};

//! Page-annotation extensions kept beside the existing page-note workflow.
//!
//! The picker stays the live owner of selection and ink. This module mirrors
//! the source-backed model for explicit export, and keeps the bounded,
//! validated drawing a saved page comment may carry beside its PNG. That
//! drawing is draft-file data: it is not sent to a runner or model and is
//! never replayed into a live page.
//!
//! T3 Code: PickPreload.ts, AnnotationKeyboard.ts and PreviewView.tsx at
//! c2fcbd79523e0731a6d0ed354c3ec1e36713bb88 (MIT,
//! docs/third-party/t3-code-MIT.txt).
//! Orca: markup-drawing-model.ts, markup-gesture.ts, markup-shape-hit-test.ts,
//! markup-shape-render.ts, palette-placement.ts and the annotate delivery
//! sources at 1d0435cbba5ac4665fe71b2db2e3486fb2920005 (MIT, ORCA-MIT.txt).

mod model;

pub(crate) use model::{
    color_name, deserialize_live_shapes, deserialize_markup, display_target, AnnotationExport,
    AnnotationMarkup, Shape, TargetKind, Tool, COLORS, FONT_SIZES, WIDTHS,
};

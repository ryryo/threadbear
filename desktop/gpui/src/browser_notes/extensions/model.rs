//! The page-annotation tools and their exported drawing model.
//!
//! The live picker owns the shapes while a person draws. This model is the
//! compatibility layer used to describe and export what the picker reports,
//! and the bounded, validated record a saved page comment may keep beside
//! its PNG. The record is draft-only; it is never sent or replayed.
//!
//! Shape names, kinds and fields follow Orca's `markup-drawing-model.ts` at
//! 1d0435cbba5ac4665fe71b2db2e3486fb2920005 (MIT, see ORCA-MIT.txt beside
//! this file). The picker is the source of truth; this mirrors its wire form.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use threadbear_core::tr;

/// The tools the page picker offers. The first two keep the existing GPUI
/// element/area switch; the rest extend the same note workflow.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Tool {
    Select,
    Region,
    Marquee,
    Pen,
    Highlight,
    Arrow,
    Rect,
    Ellipse,
    Text,
    Eraser,
}

impl Tool {
    pub(crate) const ALL: [Self; 10] = [
        Self::Select,
        Self::Region,
        Self::Marquee,
        Self::Pen,
        Self::Highlight,
        Self::Arrow,
        Self::Rect,
        Self::Ellipse,
        Self::Text,
        Self::Eraser,
    ];

    pub(crate) fn id(self) -> &'static str {
        match self {
            Self::Select => "select",
            Self::Region => "region",
            Self::Marquee => "marquee",
            Self::Pen => "pen",
            Self::Highlight => "highlight",
            Self::Arrow => "arrow",
            Self::Rect => "rect",
            Self::Ellipse => "ellipse",
            Self::Text => "text",
            Self::Eraser => "erase",
        }
    }

    pub(crate) fn from_id(id: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|tool| tool.id() == id)
    }

    pub(crate) fn next(self) -> Self {
        let index = Self::ALL
            .into_iter()
            .position(|tool| tool == self)
            .unwrap_or(0);
        Self::ALL[(index + 1) % Self::ALL.len()]
    }

    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::Select => tr!("Select"),
            Self::Region => tr!("Area"),
            Self::Marquee => tr!("Group"),
            Self::Pen => tr!("Draw"),
            Self::Highlight => tr!("Highlight"),
            Self::Arrow => tr!("Arrow"),
            Self::Rect => tr!(context "Drawing tool", "Box"),
            Self::Ellipse => tr!("Oval"),
            Self::Text => tr!(context "Drawing tool", "Text"),
            Self::Eraser => tr!("Erase"),
        }
    }
}

/// The picker's fixed ink choices. They become exported PNG content, so they
/// stay independent of the app's UI theme.
pub(crate) const COLORS: [(&str, &str); 7] = [
    ("#ef4444", "Red"),
    ("#f97316", "Orange"),
    ("#eab308", "Yellow"),
    ("#22c55e", "Green"),
    ("#3b82f6", "Blue"),
    ("#111827", "Black"),
    ("#ffffff", "White"),
];
pub(crate) const WIDTHS: [f32; 3] = [2., 4., 8.];
pub(crate) const FONT_SIZES: [f32; 5] = [14., 18., 24., 32., 48.];

/// Bounds on a saved drawing. The picker is deliberately more generous than
/// a note can be: a person may draw for a while, but a draft file must not
/// grow without limit or accept a shape it cannot render.
pub(crate) const MAX_MARKUP_SHAPES: usize = 512;
pub(crate) const MAX_MARKUP_POINTS_PER_SHAPE: usize = 4096;
pub(crate) const MAX_MARKUP_POINTS: usize = 32_768;
pub(crate) const MAX_MARKUP_TEXT_CHARS: usize = 2_000;
pub(crate) const MAX_MARKUP_DOCUMENT_CHARS: usize = 2_048;
pub(crate) const MAX_MARKUP_BYTES: usize = 512 * 1024;
const MAX_MARKUP_COORDINATE: f32 = 1_000_000.;

pub(crate) fn color_name(color: &str) -> &'static str {
    match COLORS
        .into_iter()
        .find_map(|(value, name)| (value == color).then_some(name))
        .unwrap_or("Colour")
    {
        "Red" => tr!("Red"),
        "Orange" => tr!("Orange"),
        "Yellow" => tr!("Yellow"),
        "Green" => tr!("Green"),
        "Blue" => tr!("Blue"),
        "Black" => tr!("Black"),
        "White" => tr!("White"),
        _ => tr!("Colour"),
    }
}

/// A point in CSS viewport pixels, the coordinate space the picker reports.
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
pub(crate) struct Point {
    pub(crate) x: f32,
    pub(crate) y: f32,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
pub(crate) struct Rect {
    pub(crate) x: f32,
    pub(crate) y: f32,
    pub(crate) width: f32,
    pub(crate) height: f32,
}

impl Rect {
    pub(crate) fn between(from: Point, to: Point) -> Self {
        Self {
            x: from.x.min(to.x),
            y: from.y.min(to.y),
            width: (from.x - to.x).abs(),
            height: (from.y - to.y).abs(),
        }
    }

    pub(crate) fn union(self, other: Self) -> Self {
        if self.width <= 0. || self.height <= 0. {
            return other;
        }
        if other.width <= 0. || other.height <= 0. {
            return self;
        }
        let x = self.x.min(other.x);
        let y = self.y.min(other.y);
        let right = (self.x + self.width).max(other.x + other.width);
        let bottom = (self.y + self.height).max(other.y + other.height);
        Self {
            x,
            y,
            width: right - x,
            height: bottom - y,
        }
    }

    pub(crate) fn padded(self, amount: f32) -> Self {
        Self {
            x: self.x - amount,
            y: self.y - amount,
            width: self.width + amount * 2.,
            height: self.height + amount * 2.,
        }
    }
}

const DEFAULT_COLOR: &str = "#ef4444";
const DEFAULT_WIDTH: f32 = 4.;
const DEFAULT_FONT_SIZE: f32 = 18.;

fn default_color() -> String {
    DEFAULT_COLOR.to_owned()
}

const fn default_width() -> f32 {
    DEFAULT_WIDTH
}

const fn default_font_size() -> f32 {
    DEFAULT_FONT_SIZE
}

/// One exported shape. The tag is the picker's `kind`. Unknown fields are
/// ignored; a future `kind` is not deserialized by this typed export while
/// the picker keeps drawing it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub(crate) enum Shape {
    Pen {
        #[serde(default = "default_color")]
        color: String,
        #[serde(default = "default_width")]
        width: f32,
        #[serde(default)]
        points: Vec<Point>,
    },
    Highlight {
        #[serde(default = "default_color")]
        color: String,
        #[serde(default = "default_width")]
        width: f32,
        #[serde(default)]
        points: Vec<Point>,
    },
    Arrow {
        #[serde(default = "default_color")]
        color: String,
        #[serde(default = "default_width")]
        width: f32,
        from: Point,
        to: Point,
    },
    Rect {
        #[serde(default = "default_color")]
        color: String,
        #[serde(default = "default_width")]
        width: f32,
        from: Point,
        to: Point,
    },
    Ellipse {
        #[serde(default = "default_color")]
        color: String,
        #[serde(default = "default_width")]
        width: f32,
        from: Point,
        to: Point,
    },
    Text {
        #[serde(default = "default_color")]
        color: String,
        #[serde(default)]
        at: Point,
        #[serde(default)]
        text: String,
        #[serde(rename = "fontSize", default = "default_font_size")]
        font_size: f32,
    },
}

impl Shape {
    pub(crate) fn kind(&self) -> &'static str {
        match self {
            Self::Pen { .. } => "pen",
            Self::Highlight { .. } => "highlight",
            Self::Arrow { .. } => "arrow",
            Self::Rect { .. } => "rect",
            Self::Ellipse { .. } => "ellipse",
            Self::Text { .. } => "text",
        }
    }

    pub(crate) fn color(&self) -> &str {
        match self {
            Self::Pen { color, .. }
            | Self::Highlight { color, .. }
            | Self::Arrow { color, .. }
            | Self::Rect { color, .. }
            | Self::Ellipse { color, .. }
            | Self::Text { color, .. } => color.as_str(),
        }
    }

    /// A shape read from a page or a draft must be finite, one of the fixed
    /// palette values, and small enough to draw without a surprise. Anything
    /// else is not rendered or saved; the note and its PNG stay.
    pub(crate) fn is_bounded(&self) -> bool {
        if !COLORS.iter().any(|(value, _)| *value == self.color()) {
            return false;
        }
        match self {
            Self::Pen { width, points, .. } | Self::Highlight { width, points, .. } => {
                WIDTHS.contains(width) && bounded_points(points)
            }
            Self::Arrow {
                width, from, to, ..
            }
            | Self::Rect {
                width, from, to, ..
            }
            | Self::Ellipse {
                width, from, to, ..
            } => {
                WIDTHS.contains(width)
                    && bounded_point(*from)
                    && bounded_point(*to)
                    && (*from != *to)
            }
            Self::Text {
                at,
                text,
                font_size,
                ..
            } => FONT_SIZES.contains(font_size) && bounded_point(*at) && text_is_bounded(text),
        }
    }

    pub(crate) fn point_count(&self) -> usize {
        match self {
            Self::Pen { points, .. } | Self::Highlight { points, .. } => points.len(),
            Self::Arrow { .. } | Self::Rect { .. } | Self::Ellipse { .. } => 2,
            Self::Text { .. } => 1,
        }
    }

    /// The ink's box in CSS pixels. Text has no font engine here, so its
    /// width is a bounded estimate; the picker sends the exact box when it
    /// exports, and only that exact value is used for clipping screenshots.
    pub(crate) fn bounds(&self) -> Rect {
        match self {
            Self::Pen { width, points, .. } | Self::Highlight { width, points, .. } => {
                let width = if matches!(self, Self::Highlight { .. }) {
                    width * 4.
                } else {
                    *width
                };
                points_bounds(points).padded(width / 2.)
            }
            Self::Arrow {
                width, from, to, ..
            }
            | Self::Rect {
                width, from, to, ..
            }
            | Self::Ellipse {
                width, from, to, ..
            } => Rect::between(*from, *to).padded(width / 2.),
            Self::Text {
                at,
                text,
                font_size,
                ..
            } => Rect {
                x: at.x,
                y: at.y,
                width: (text.chars().count() as f32 * font_size * 0.62).max(1.),
                height: (font_size * 1.2).max(1.),
            },
        }
    }
}

fn bounded_point(point: Point) -> bool {
    point.x.is_finite()
        && point.y.is_finite()
        && point.x.abs() <= MAX_MARKUP_COORDINATE
        && point.y.abs() <= MAX_MARKUP_COORDINATE
}

fn bounded_points(points: &[Point]) -> bool {
    !points.is_empty()
        && points.len() <= MAX_MARKUP_POINTS_PER_SHAPE
        && points.iter().copied().all(bounded_point)
}

fn text_is_bounded(text: &str) -> bool {
    !text.is_empty()
        && text.chars().count() <= MAX_MARKUP_TEXT_CHARS
        && !text
            .chars()
            .any(|character| character.is_control() && character != '\n')
}

fn shapes_are_bounded(shapes: &[Shape]) -> bool {
    if shapes.is_empty() || shapes.len() > MAX_MARKUP_SHAPES {
        return false;
    }
    let mut points = 0usize;
    for shape in shapes {
        if !shape.is_bounded() {
            return false;
        }
        points = points.saturating_add(shape.point_count());
        if points > MAX_MARKUP_POINTS {
            return false;
        }
    }
    true
}

fn points_bounds(points: &[Point]) -> Rect {
    let Some(first) = points.first() else {
        return Rect::default();
    };
    let (mut left, mut top, mut right, mut bottom) = (first.x, first.y, first.x, first.y);
    for point in &points[1..] {
        left = left.min(point.x);
        top = top.min(point.y);
        right = right.max(point.x);
        bottom = bottom.max(point.y);
    }
    Rect {
        x: left,
        y: top,
        width: right - left,
        height: bottom - top,
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub(crate) struct ElementTarget {
    #[serde(default)]
    pub(crate) tag: String,
    #[serde(default)]
    pub(crate) label: String,
    pub(crate) rect: Rect,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub(crate) struct RegionTarget {
    pub(crate) rect: Rect,
}

/// The explicit export of a confirmed page note. It is additive and unknown
/// fields are tolerated, so a later picker can add drawing detail without
/// changing `PageNote`, drafts or history.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub(crate) struct AnnotationExport {
    #[serde(default = "version_one")]
    pub(crate) version: u32,
    #[serde(default)]
    pub(crate) url: String,
    #[serde(default)]
    pub(crate) title: String,
    #[serde(default)]
    pub(crate) target: String,
    #[serde(default)]
    pub(crate) comment: String,
    #[serde(default)]
    pub(crate) picture: bool,
    #[serde(default)]
    pub(crate) elements: Vec<ElementTarget>,
    #[serde(default)]
    pub(crate) regions: Vec<RegionTarget>,
    #[serde(default)]
    pub(crate) shapes: Vec<Shape>,
}

const fn version_one() -> u32 {
    1
}

impl AnnotationExport {
    pub(crate) fn for_note(
        url: String,
        title: String,
        target: String,
        comment: String,
        picture: bool,
    ) -> Self {
        Self {
            version: 1,
            url,
            title,
            target,
            comment,
            picture,
            elements: Vec::new(),
            regions: Vec::new(),
            shapes: Vec::new(),
        }
    }

    pub(crate) fn drawing_bounds(&self) -> Option<Rect> {
        self.shapes
            .iter()
            .map(Shape::bounds)
            .reduce(Rect::union)
            .filter(|rect| rect.width > 0. && rect.height > 0.)
    }

    /// The whole note's box: elements, regions and ink together. The picker
    /// uses the same union for its screenshot crop; this is the export view.
    pub(crate) fn target_bounds(&self) -> Option<Rect> {
        let mut bounds = self.drawing_bounds();
        for element in &self.elements {
            bounds = Some(bounds.map_or(element.rect, |rect| rect.union(element.rect)));
        }
        for region in &self.regions {
            bounds = Some(bounds.map_or(region.rect, |rect| rect.union(region.rect)));
        }
        bounds.filter(|rect| rect.width > 0. && rect.height > 0.)
    }

    /// A plain-text export for Copy details. It contains only what the person
    /// confirmed: no draft text, no page HTML and no form values.
    pub(crate) fn to_text(&self) -> String {
        use std::fmt::Write as _;
        let mut out = String::from("Page comment\n");
        if !self.title.is_empty() {
            out.push_str(&self.title);
            out.push('\n');
        }
        out.push('\n');
        if self.comment.is_empty() {
            out.push_str("No comment\n");
        } else {
            out.push_str(&self.comment);
            out.push('\n');
        }
        out.push('\n');
        if !self.url.is_empty() {
            let _ = writeln!(out, "URL: {}", self.url);
        }
        if !self.target.is_empty() {
            let _ = writeln!(out, "Target: {}", self.target);
        }
        let _ = writeln!(
            out,
            "Picture: {}",
            if self.picture { "attached" } else { "none" }
        );
        if !self.elements.is_empty() {
            let names = self
                .elements
                .iter()
                .map(|element| {
                    if element.label.is_empty() {
                        element.tag.clone()
                    } else {
                        element.label.clone()
                    }
                })
                .collect::<Vec<_>>()
                .join(", ");
            let _ = writeln!(out, "Elements: {} ({names})", self.elements.len());
        }
        if !self.regions.is_empty() {
            let _ = writeln!(out, "Regions: {}", self.regions.len());
        }
        if let Some(area) = self.target_bounds() {
            let _ = writeln!(
                out,
                "Target area: {:.0}x{:.0} px",
                area.width.round(),
                area.height.round()
            );
        }
        if !self.shapes.is_empty() {
            let kinds = self
                .shapes
                .iter()
                .map(|shape| format!("{} {}", shape.kind(), shape.color()))
                .collect::<Vec<_>>()
                .join(", ");
            let bounds = self
                .drawing_bounds()
                .map(|rect| format!(", {:.0}x{:.0} px", rect.width.round(), rect.height.round()))
                .unwrap_or_default();
            let _ = writeln!(
                out,
                "Drawing: {} shapes ({kinds}){bounds}",
                self.shapes.len()
            );
        }
        if self.version != 1 {
            let _ = writeln!(out, "Export version: {}", self.version);
        }
        out
    }
}

/// The optional drawing a saved page comment keeps beside its PNG. This is
/// draft-file data only: it never goes to a runner, a model or the picker
/// again. `document` is the same cleaned URL the note shows; `revision` is
/// the picker's shape generation at the confirmation that produced it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub(crate) struct AnnotationMarkup {
    #[serde(default = "version_one")]
    pub(crate) version: u32,
    #[serde(default)]
    pub(crate) document: String,
    #[serde(default)]
    pub(crate) revision: u32,
    #[serde(default)]
    pub(crate) shapes: Vec<Shape>,
}

impl AnnotationMarkup {
    /// Keep a confirmed drawing only when every shape is one the picker can
    /// draw and the document is the note's own. An invalid result is `None`,
    /// so the surrounding note and image still attach.
    pub(crate) fn new(document: String, revision: u32, shapes: Vec<Shape>) -> Option<Self> {
        let markup = Self {
            version: 1,
            document,
            revision,
            shapes,
        };
        markup.is_bounded().then_some(markup)
    }

    pub(crate) fn is_bounded(&self) -> bool {
        self.version == 1
            && !self.document.is_empty()
            && self.document.chars().count() <= MAX_MARKUP_DOCUMENT_CHARS
            && !self.document.chars().any(char::is_control)
            && shapes_are_bounded(&self.shapes)
            && serde_json::to_vec(&self.shapes).is_ok_and(|bytes| bytes.len() <= MAX_MARKUP_BYTES)
    }

    /// The saved drawing belongs to this note only while its cleaned URL is
    /// the same. A draft restored on another page keeps the note and PNG but
    /// not the vector model.
    pub(crate) fn valid_for(&self, url: &str) -> bool {
        let document = super::super::geometry::clean_url(url);
        !document.is_empty() && self.document == document && self.is_bounded()
    }

    pub(crate) fn drawing_count(&self) -> usize {
        self.shapes.len()
    }
}

/// A page can be newer than this app: a shape kind this build does not know
/// is ignored rather than failing the whole selection. `shapeCount` then no
/// longer matches, so the drawing is not saved; the screenshot still is.
pub(crate) fn deserialize_live_shapes<'de, D>(deserializer: D) -> Result<Vec<Shape>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let values = Vec::<Value>::deserialize(deserializer)?;
    if values.len() > MAX_MARKUP_SHAPES {
        return Ok(Vec::new());
    }
    let mut points = 0usize;
    let mut shapes = Vec::new();
    for value in values {
        let Ok(shape) = serde_json::from_value::<Shape>(value) else {
            continue;
        };
        if !shape.is_bounded() {
            continue;
        }
        points = points.saturating_add(shape.point_count());
        if points > MAX_MARKUP_POINTS {
            return Ok(Vec::new());
        }
        shapes.push(shape);
    }
    Ok(shapes)
}

/// A `PageNote`'s markup is optional and fail-closed: an older note has none,
/// an unknown or oversized one reads as none, and the note still loads.
pub(crate) fn deserialize_markup<'de, D>(
    deserializer: D,
) -> Result<Option<AnnotationMarkup>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = Option::<Value>::deserialize(deserializer)?;
    Ok(value
        .and_then(|value| serde_json::from_value::<AnnotationMarkup>(value).ok())
        .filter(AnnotationMarkup::is_bounded))
}

/// The legacy picker target tokens stay meaningful; the extension tokens are
/// mapped only at the note boundary, so old drafts and history read the same.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum TargetKind {
    Element,
    Region,
    Drawing,
    Multi,
}

impl TargetKind {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Element => "element",
            Self::Region => "region",
            Self::Drawing => "drawing",
            Self::Multi => "multi",
        }
    }
}

pub(crate) fn display_target(label: &str) -> (String, TargetKind) {
    match label {
        "Element: <drawing>" => ("Drawing".to_owned(), TargetKind::Drawing),
        "Element: <multi>" => ("Multiple targets".to_owned(), TargetKind::Multi),
        "Selected region" => ("Selected region".to_owned(), TargetKind::Region),
        other => (other.to_owned(), TargetKind::Element),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn every_tool_has_an_id_and_cycles_back() {
        for tool in Tool::ALL {
            assert_eq!(Tool::from_id(tool.id()), Some(tool));
            assert!(!tool.label().is_empty());
            let mut cycled = tool;
            for _ in 0..Tool::ALL.len() {
                cycled = cycled.next();
            }
            assert_eq!(cycled, tool);
        }
    }

    #[test]
    fn legacy_and_extension_targets_keep_their_meaning() {
        assert_eq!(
            display_target("Element: <button>"),
            ("Element: <button>".to_owned(), TargetKind::Element)
        );
        assert_eq!(
            display_target("Selected region"),
            ("Selected region".to_owned(), TargetKind::Region)
        );
        assert_eq!(
            display_target("Element: <drawing>"),
            ("Drawing".to_owned(), TargetKind::Drawing)
        );
        assert_eq!(
            display_target("Element: <multi>"),
            ("Multiple targets".to_owned(), TargetKind::Multi)
        );
    }

    #[test]
    fn a_confirmed_note_exports_only_the_comment_and_its_target() {
        let export = AnnotationExport::for_note(
            "https://example.test/a".to_owned(),
            "Example".to_owned(),
            "Element: <button>".to_owned(),
            "Make it blue".to_owned(),
            true,
        );
        let text = export.to_text();
        assert!(text.contains("Example"));
        assert!(text.contains("Make it blue"));
        assert!(text.contains("https://example.test/a"));
        assert!(text.contains("Target: Element: <button>"));
        assert!(text.contains("Picture: attached"));
    }

    #[test]
    fn picker_json_round_trips_and_keeps_the_drawn_ink() {
        let value = json!({
            "version": 1,
            "url": "https://example.test/a",
            "title": "Example",
            "target": "Multiple targets",
            "comment": "Make both blue",
            "picture": true,
            "elements": [
                { "tag": "button", "label": "button#save", "rect": { "x": 10.0, "y": 20.0, "width": 30.0, "height": 12.0 } }
            ],
            "regions": [
                { "id": "region_1", "rect": { "x": 1.0, "y": 2.0, "width": 8.0, "height": 9.0 } }
            ],
            "shapes": [
                { "kind": "pen", "id": "pen_1", "color": "#ef4444", "width": 4.0,
                  "points": [{ "x": 1.0, "y": 2.0 }, { "x": 11.0, "y": 22.0 }] },
                { "kind": "text", "id": "text_1", "color": "#111827",
                  "at": { "x": 10.0, "y": 20.0 }, "text": "hello", "fontSize": 18.0 }
            ],
            "futureField": true
        });
        let export: AnnotationExport = serde_json::from_value(value).unwrap();
        assert_eq!(export.version, 1);
        assert_eq!(export.elements.len(), 1);
        assert_eq!(export.regions.len(), 1);
        assert_eq!(export.shapes.len(), 2);
        assert_eq!(export.shapes[0].kind(), "pen");
        assert_eq!(export.shapes[1].kind(), "text");
        let bounds = export.drawing_bounds().unwrap();
        assert!(bounds.width > 10.);
        assert!(bounds.height > 20.);
        let text = export.to_text();
        assert!(text.contains("Drawing: 2 shapes (pen #ef4444, text #111827)"));
        assert!(text.contains("Elements: 1 (button#save)"));
        assert!(text.contains("Regions: 1"));
    }

    #[test]
    fn shape_bounds_include_the_stroke_and_a_highlight_is_wider() {
        let pen = Shape::Pen {
            color: DEFAULT_COLOR.to_owned(),
            width: 4.,
            points: vec![Point { x: 10., y: 10. }, Point { x: 20., y: 20. }],
        };
        let highlight = Shape::Highlight {
            color: DEFAULT_COLOR.to_owned(),
            width: 4.,
            points: vec![Point { x: 10., y: 10. }, Point { x: 20., y: 20. }],
        };
        assert_eq!(
            pen.bounds(),
            Rect {
                x: 8.,
                y: 8.,
                width: 14.,
                height: 14.
            }
        );
        assert_eq!(
            highlight.bounds(),
            Rect {
                x: 2.,
                y: 2.,
                width: 26.,
                height: 26.
            }
        );
    }

    fn pen() -> Shape {
        Shape::Pen {
            color: DEFAULT_COLOR.to_owned(),
            width: 4.,
            points: vec![Point { x: 10., y: 10. }, Point { x: 20., y: 20. }],
        }
    }

    #[test]
    fn a_saved_drawing_keeps_its_document_and_revision() {
        let markup =
            AnnotationMarkup::new("https://example.test/a".to_owned(), 7, vec![pen()]).unwrap();
        assert_eq!(markup.version, 1);
        assert_eq!(markup.revision, 7);
        assert_eq!(markup.drawing_count(), 1);
        assert!(markup.valid_for("https://example.test/a?secret=x#y"));
        assert!(!markup.valid_for("https://example.test/other"));
        let json = serde_json::to_value(&markup).unwrap();
        let round_trip: AnnotationMarkup = serde_json::from_value(json).unwrap();
        assert_eq!(round_trip, markup);
    }

    #[test]
    fn a_drawing_outside_the_palette_or_bounds_is_not_saved() {
        let off_palette = Shape::Pen {
            color: "url(javascript:alert(1))".to_owned(),
            width: 4.,
            points: vec![Point { x: 1., y: 1. }],
        };
        assert!(
            AnnotationMarkup::new("https://example.test".to_owned(), 0, vec![off_palette])
                .is_none()
        );
        let off_width = Shape::Pen {
            color: DEFAULT_COLOR.to_owned(),
            width: 7.,
            points: vec![Point { x: 1., y: 1. }],
        };
        assert!(
            AnnotationMarkup::new("https://example.test".to_owned(), 0, vec![off_width]).is_none()
        );
        let unbounded = Shape::Pen {
            color: DEFAULT_COLOR.to_owned(),
            width: 4.,
            points: vec![Point {
                x: f32::INFINITY,
                y: 1.,
            }],
        };
        assert!(
            AnnotationMarkup::new("https://example.test".to_owned(), 0, vec![unbounded]).is_none()
        );
        assert!(AnnotationMarkup::new("https://example.test".to_owned(), 0, Vec::new()).is_none());
    }

    #[test]
    fn a_page_markup_with_an_unknown_kind_is_ignored_not_whole_note_lost() {
        #[derive(Deserialize)]
        struct Saved {
            #[serde(default, deserialize_with = "deserialize_markup")]
            markup: Option<AnnotationMarkup>,
        }
        let old: Saved = serde_json::from_value(json!({})).unwrap();
        assert_eq!(old.markup, None);
        let bad: Saved = serde_json::from_value(json!({
            "markup": { "version": 1, "document": "https://example.test", "revision": 1,
                        "shapes": [{ "kind": "future", "color": "#ef4444" }] }
        }))
        .unwrap();
        assert_eq!(bad.markup, None);
        let good: Saved = serde_json::from_value(json!({
            "markup": { "version": 1, "document": "https://example.test", "revision": 1,
                        "shapes": [{ "kind": "pen", "color": "#ef4444", "width": 4.0,
                                     "points": [{ "x": 1.0, "y": 2.0 }] }] }
        }))
        .unwrap();
        assert_eq!(good.markup.unwrap().drawing_count(), 1);
    }

    #[test]
    fn a_live_selection_skips_a_future_shape_without_failing() {
        #[derive(Deserialize)]
        struct Live {
            #[serde(default, deserialize_with = "deserialize_live_shapes")]
            shapes: Vec<Shape>,
        }
        let live: Live = serde_json::from_value(json!({
            "shapes": [
                { "kind": "pen", "color": "#ef4444", "width": 4.0,
                  "points": [{ "x": 1.0, "y": 2.0 }, { "x": 3.0, "y": 4.0 }] },
                { "kind": "future", "color": "#ef4444" },
                { "kind": "text", "color": "#111827", "at": { "x": 1.0, "y": 1.0 },
                  "text": "hello", "fontSize": 18.0 }
            ]
        }))
        .unwrap();
        assert_eq!(live.shapes.len(), 2);
        assert_eq!(live.shapes[0].kind(), "pen");
        assert_eq!(live.shapes[1].kind(), "text");
    }
}

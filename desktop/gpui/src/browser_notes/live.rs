use super::extensions::{deserialize_live_shapes, AnnotationMarkup, Shape, Tool};
use super::geometry::Rect;
use gpui_kit::{AsyncApp, Image, ImageFormat};
use serde::Deserialize;
use serde_json::{json, Value};
use std::cell::Cell;
use std::rc::Rc;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;
use std::time::Duration;
use threadbear_web::PanelPage;

const PICKER: &str = include_str!("picker.js");
static NEXT_PICKER: AtomicU32 = AtomicU32::new(1);

pub(super) struct Capture {
    pub(super) image: Arc<Image>,
    shapes: Vec<Shape>,
    revision: u32,
}

impl Capture {
    pub(super) fn markup(&self, document: String) -> Option<AnnotationMarkup> {
        AnnotationMarkup::new(document, self.revision, self.shapes.clone())
    }
}

#[derive(Deserialize)]
pub(super) struct Selection {
    target: Option<String>,
    #[serde(rename = "selectionVersion")]
    pub(super) version: u32,
    pub(super) anchor: Option<Anchor>,
    #[serde(default)]
    pub(super) tool: String,
    #[serde(default, rename = "shapeCount")]
    pub(super) shape_count: u32,
    #[serde(default, rename = "shapeRevision")]
    pub(super) shape_revision: u32,
    #[serde(default, rename = "canUndo")]
    pub(super) can_undo: bool,
    #[serde(default, rename = "canRedo")]
    pub(super) can_redo: bool,
    #[serde(default, rename = "textRequest")]
    pub(super) text_request: Option<TextRequest>,
    #[serde(default)]
    pub(super) moved: bool,
    #[serde(default)]
    pub(super) frame: bool,
    #[serde(default)]
    pub(super) small: bool,
    #[serde(default)]
    pub(super) lost: bool,
}

/// A text placement the page has reserved, in CSS viewport coordinates.
/// The text itself stays in GPUI until `add_text` sends the confirmed value.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq)]
pub(super) struct TextRequest {
    pub(super) id: u64,
    pub(super) x: f32,
    pub(super) y: f32,
}

impl TextRequest {
    pub(super) fn valid(&self, width: f32, height: f32) -> bool {
        self.id > 0
            && self.x.is_finite()
            && self.y.is_finite()
            && self.x >= 0.
            && self.y >= 0.
            && self.x <= width
            && self.y <= height
    }
}

/// The outline rectangle, in fractions of the visible page.
#[derive(Clone, Copy, Deserialize)]
pub(super) struct Anchor {
    pub(super) x: f32,
    pub(super) y: f32,
    pub(super) w: f32,
    pub(super) h: f32,
}

impl Anchor {
    pub(super) fn valid(&self) -> bool {
        self.x.is_finite()
            && self.y.is_finite()
            && self.w.is_finite()
            && self.h.is_finite()
            && self.w > 0.
            && self.h > 0.
    }
}

impl Selection {
    pub(super) fn label(&self) -> Option<String> {
        let target = self.target.as_deref()?;
        if target == "region" {
            return Some("Selected region".to_owned());
        }
        if target.is_empty()
            || target.len() > 64
            || !target
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'-')
        {
            return None;
        }
        Some(format!("Element: <{target}>"))
    }
}

#[derive(Deserialize, PartialEq)]
struct Stamp {
    view: View,
    rect: CssRect,
    target: String,
    #[serde(rename = "selectionVersion")]
    selection_version: u32,
    #[serde(default)]
    tool: String,
    #[serde(default, rename = "shapeCount")]
    shape_count: u32,
    #[serde(default, rename = "shapeRevision")]
    shape_revision: u32,
    #[serde(default, rename = "textRequest")]
    text_request: Option<TextRequest>,
    #[serde(default, deserialize_with = "deserialize_live_shapes")]
    shapes: Vec<Shape>,
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct View {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    scroll_x: f64,
    scroll_y: f64,
    scale: f64,
    device_pixel_ratio: f64,
}

#[derive(Deserialize, PartialEq)]
struct CssRect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

impl Stamp {
    fn rect(&self) -> Option<Rect> {
        let view = &self.view;
        if view.width <= 0. || view.height <= 0. {
            return None;
        }
        let x = (self.rect.x - view.x) / view.width;
        let y = (self.rect.y - view.y) / view.height;
        Some(Rect::between(
            (x, y),
            (
                x + self.rect.width / view.width,
                y + self.rect.height / view.height,
            ),
        ))
    }
}

pub(super) struct LivePicker {
    pub(super) page: Rc<PanelPage>,
    id: u32,
    context: Cell<Option<i64>>,
    stopped: Cell<bool>,
}

impl LivePicker {
    pub(super) fn new(page: Rc<PanelPage>) -> Self {
        Self {
            page,
            id: NEXT_PICKER.fetch_add(1, Ordering::Relaxed),
            context: Cell::new(None),
            stopped: Cell::new(false),
        }
    }

    fn eval_params(&self, expression: String) -> Option<Value> {
        Some(json!({
            "expression": expression,
            "contextId": self.context.get()?,
            "returnByValue": true,
            "awaitPromise": true,
            "silent": true,
        }))
    }

    fn command(&self, command: &str) -> Option<Value> {
        self.eval_params(format!(
            "globalThis.threadbearPicker?.id === {} ? globalThis.threadbearPicker.{command} : null",
            self.id,
        ))
    }

    async fn eval(&self, params: Value, cx: &AsyncApp) -> Option<Value> {
        value(call(&self.page, "Runtime.evaluate", params, cx).await?)
    }

    pub(super) async fn start(&self, element: bool, cx: &AsyncApp) -> Option<()> {
        let frame = call(&self.page, "Page.getFrameTree", json!({}), cx).await?;
        let frame_id = frame["frameTree"]["frame"]["id"].as_str()?;
        let world = call(
            &self.page,
            "Page.createIsolatedWorld",
            json!({"frameId": frame_id, "worldName": "threadbear-picker", "grantUniveralAccess": false}),
            cx,
        )
        .await?;
        self.context.set(world["executionContextId"].as_i64());
        if self.stopped.get() {
            return None;
        }
        let installed = self
            .eval(
                self.eval_params(format!("{PICKER}({}, {element})", self.id))?,
                cx,
            )
            .await;
        if self.stopped.get() || installed != Some(json!(true)) {
            self.stop();
            return None;
        }
        Some(())
    }

    // Only one outstanding listener. It finishes on selection, explicit
    // teardown, or destruction of this specific document's isolated world.
    pub(super) async fn next(&self) -> Option<Selection> {
        let response = self
            .page
            .devtools("Runtime.evaluate", self.command("next()")?)
            .await;
        serde_json::from_value(value(response.ok()?.ok()?)?).ok()
    }

    pub(super) fn stop(&self) {
        self.stopped.set(true);
        if let Some(params) = self.command("stop()") {
            drop(self.page.devtools("Runtime.evaluate", params));
        }
    }

    fn dispatch(&self, call: String) -> bool {
        let Some(params) = self.command(&call) else {
            return false;
        };
        drop(self.page.devtools("Runtime.evaluate", params));
        true
    }

    /// Toolbar choices travel as allowlisted enum ids, never page input.
    pub(super) fn set_tool(&self, tool: Tool) -> bool {
        self.dispatch(format!("setTool({})", json!(tool.id())))
    }

    pub(super) fn set_color(&self, color: &str) -> bool {
        let Ok(color) = serde_json::to_string(color) else {
            return false;
        };
        self.dispatch(format!("setColor({color})"))
    }

    pub(super) fn set_width(&self, width: f32) -> bool {
        self.dispatch(format!("setWidth({width})"))
    }

    pub(super) fn set_font_size(&self, size: f32) -> bool {
        self.dispatch(format!("setFontSize({size})"))
    }

    pub(super) fn undo(&self) -> bool {
        self.dispatch("undo()".to_owned())
    }

    pub(super) fn redo(&self) -> bool {
        self.dispatch("redo()".to_owned())
    }

    /// Send only a confirmed text shape, in the picker's isolated world.
    /// `text` is JSON-escaped, never interpolated as page script.
    pub(super) async fn add_text(
        &self,
        id: u64,
        x: f32,
        y: f32,
        text: &str,
        cx: &AsyncApp,
    ) -> bool {
        if id == 0 || !x.is_finite() || !y.is_finite() {
            return false;
        }
        let Ok(text) = serde_json::to_string(text) else {
            return false;
        };
        // Line separators are legal JSON but can terminate an older JS string.
        let text = text
            .replace('\u{2028}', "\\u2028")
            .replace('\u{2029}', "\\u2029");
        let Some(params) = self.command(&format!("addText({id}, {x}, {y}, {text})")) else {
            return false;
        };
        self.eval(params, cx).await == Some(json!(true))
    }

    pub(super) fn cancel_text(&self, id: u64) {
        if id == 0 {
            return;
        }
        if let Some(params) = self.command(&format!("cancelText({id})")) {
            drop(self.page.devtools("Runtime.evaluate", params));
        }
    }

    pub(super) async fn capture(
        &self,
        version: u32,
        shape_count: u32,
        shape_revision: u32,
        tool: &str,
        cx: &AsyncApp,
    ) -> Option<Capture> {
        let before: Stamp =
            serde_json::from_value(self.eval(self.command("prepare()")?, cx).await?).ok()?;
        if before.selection_version != version
            || before.shape_count != shape_count
            || before.shape_revision != shape_revision
            || before.tool.as_str() != tool
            || before.text_request.is_some()
        {
            return None;
        }
        let picture = call(
            &self.page,
            "Page.captureScreenshot",
            json!({"format": "png", "captureBeyondViewport": false}),
            cx,
        )
        .await?;
        let after: Stamp =
            serde_json::from_value(self.eval(self.command("stamp(true)")?, cx).await?).ok()?;
        if self.stopped.get() || before != after {
            return None;
        }
        let png = picture["data"].as_str()?;
        if png.len() > 28 * 1024 * 1024 {
            return None;
        }
        let bytes = threadbear_core::folders::base64_decode(png)?;
        let rect = before.rect()?;
        // A shape this build could not read leaves `shapeCount` higher than
        // the typed list. Keep the PNG and drop the vector model, rather than
        // saving a drawing different from the one the person confirmed.
        let shapes = if after.shapes.len() == after.shape_count as usize {
            after.shapes.clone()
        } else {
            Vec::new()
        };
        let revision = after.shape_revision;
        let image = cx
            .background_executor()
            .spawn(async move { crop(&bytes, rect) })
            .await?;
        Some(Capture {
            image,
            shapes,
            revision,
        })
    }
}

fn value(mut result: Value) -> Option<Value> {
    (result.get("exceptionDetails").is_none()).then(|| result["result"]["value"].take())
}

async fn call(page: &PanelPage, method: &str, params: Value, cx: &AsyncApp) -> Option<Value> {
    let response = page.devtools(method, params);
    let timeout = cx.background_executor().timer(Duration::from_secs(5));
    futures::pin_mut!(timeout);
    match futures::future::select(response, timeout).await {
        futures::future::Either::Left((Ok(Ok(result)), _)) => Some(result),
        _ => None,
    }
}

fn crop(bytes: &[u8], rect: Rect) -> Option<Arc<Image>> {
    use image::{ImageDecoder as _, ImageEncoder as _};
    let mut decoder = image::codecs::png::PngDecoder::new(std::io::Cursor::new(bytes)).ok()?;
    let profile = decoder.icc_profile().ok().flatten();
    let picture = image::DynamicImage::from_decoder(decoder).ok()?;
    let (x, y, w, h) = rect.pixels(picture.width(), picture.height())?;
    let picture = picture.crop_imm(x, y, w, h);
    let mut out = Vec::new();
    let mut encoder = image::codecs::png::PngEncoder::new(&mut out);
    if let Some(profile) = profile {
        encoder.set_icc_profile(profile).ok()?;
    }
    picture.write_with_encoder(encoder).ok()?;
    Some(Arc::new(Image::from_bytes(ImageFormat::Png, out)))
}

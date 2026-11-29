// The first native pointer route for an embedded Browser tab.
//
// This module supports click and hover. It reuses the
// existing browser_direct ownership, current-page, expiry, viewport and busy
// gate, then sends Chromium input to the exact PanelPage. It never
// moves the desktop pointer, changes AppKit focus, opens a context menu, sends
// a key, starts a drag or file drop, or reads the clipboard.
//
// The renderer half resolves an optional reference through the existing
// control.js registry and returns one bounded top-frame viewport point. The
// exact caller payload for control.js is documented in the W02 report:
//
//   { action: "native_pointer_target", epoch, deadline, kind,
//     ref? , x?, y? }
//
// and its result is:
//
//   { status: "done", x, y, width?, height?, viewportWidth, viewportHeight,
//     devicePixelRatio, scrollX, scrollY, hit, protected, version }
//
// The last click target query arms matching pointer-downs in the isolated
// world. No physical input counter or earlier renderer input is cleared.
//
// `hit` is true when the element at the point is the target or a descendant of
// it; for a coordinate target it means an element was found. `protected` is
// true when that point is a protected field (or inside one), so a click is
// refused before dispatch. The renderer action checks the address/epoch and
// reference registry itself; this module rechecks the page around the async
// query and each CEF event.

use super::AsyncApp;
use super::{Request, TabControl};
use serde::Deserialize;
use serde_json::{json, Value};
use std::rc::Rc;
use threadbear_web::environment::{self, Layout, Size};
use threadbear_web::{direct_input, CefInput, MouseButtonType, PanelPage};

/// The public JSON shape, flattened into the parent's `Command`.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) struct Spec {
    pub kind: Kind,
    #[serde(default)]
    pub x: Option<f64>,
    #[serde(default)]
    pub y: Option<f64>,
    #[serde(rename = "ref", default)]
    pub reference: Option<String>,
    #[serde(default)]
    pub button: Option<String>,
    #[serde(default)]
    pub count: Option<u8>,
    #[serde(default)]
    pub modifiers: Vec<String>,
    #[serde(rename = "deltaX", default)]
    pub delta_x: f64,
    #[serde(rename = "deltaY", default)]
    pub delta_y: f64,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Kind {
    Click,
    Hover,
    Wheel,
}

impl Kind {
    fn name(self) -> &'static str {
        match self {
            Self::Click => "click",
            Self::Hover => "hover",
            Self::Wheel => "wheel",
        }
    }
}

enum Target {
    Point(f64, f64),
    Reference(String),
}

struct Validated {
    kind: Kind,
    target: Target,
    button: MouseButtonType,
    count: u8,
    modifiers: u32,
}

impl Spec {
    fn validate(&self) -> Result<Validated, String> {
        let has_point = self.x.is_some() || self.y.is_some();
        if has_point && self.reference.is_some() {
            return Err(
                "native_pointer takes viewport coordinates or one reference, not both".to_owned(),
            );
        }
        if !has_point && self.reference.is_none() {
            return Err("native_pointer needs viewport coordinates or a reference".to_owned());
        }
        let target = if let Some(reference) = &self.reference {
            if reference.is_empty()
                || reference.len() > 80
                || reference.chars().any(char::is_control)
            {
                return Err("the native pointer reference is malformed".to_owned());
            }
            if self.x.is_some() || self.y.is_some() {
                return Err("a reference target has no x/y coordinates".to_owned());
            }
            Target::Reference(reference.clone())
        } else {
            let (Some(x), Some(y)) = (self.x, self.y) else {
                return Err("native_pointer needs both x and y".to_owned());
            };
            if !x.is_finite() || !y.is_finite() {
                return Err("native pointer coordinates must be finite".to_owned());
            }
            Target::Point(x, y)
        };
        let modifiers = direct_input::modifiers(self.modifiers.iter())?;
        let button = direct_input::button(self.button.as_deref().unwrap_or("left"))?;
        if button != MouseButtonType::LEFT {
            return Err(
                "native_pointer only supports the left button; right/middle context menus are not exposed"
                    .to_owned(),
            );
        }
        let count = self.count.unwrap_or(1);
        if !(1..=3).contains(&count) {
            return Err("a native click count must be 1, 2 or 3".to_owned());
        }
        match self.kind {
            Kind::Click => {
                if modifiers & direct_input::MODIFIER_CONTROL != 0 {
                    return Err(
                        "control-click can open a context menu; native_pointer does not expose it"
                            .to_owned(),
                    );
                }
                if self.delta_x != 0.0 || self.delta_y != 0.0 {
                    return Err("a click has no wheel delta".to_owned());
                }
            }
            Kind::Hover => {
                if self.count.is_some() || self.button.is_some() {
                    return Err("a hover has no button or click count".to_owned());
                }
                if self.delta_x != 0.0 || self.delta_y != 0.0 {
                    return Err("a hover has no wheel delta".to_owned());
                }
            }
            Kind::Wheel => {
                // Native CEF routes the wheel as a regular mouse event on macOS.
                // DevTools wheel dispatch can queue until a hidden page draws.
                return Err(
                    "Native wheel input is unavailable. Use scroll or scroll_container.".to_owned(),
                );
            }
        }
        Ok(Validated {
            kind: self.kind,
            target,
            button,
            count,
            modifiers,
        })
    }
}

/// One page's captured state. `stable` reuses the existing page and tab
/// identity; it is not a second registry.
struct PageState {
    generation: u64,
    inputs: u64,
    loads: u32,
    address: String,
    environment: environment::Generation,
    layout: Layout,
    zoom: f64,
    bounds: (f32, f32, f32, f32),
    picture: Option<(f64, f64)>,
    expected_viewport: (f64, f64),
}

impl PageState {
    fn new(page: &PanelPage, input: &CefInput<'_>, generation: u64) -> Option<Self> {
        let settings = page.environment().settings();
        let (canvas_width, canvas_height) = input.canvas();
        if !(canvas_width >= 1.0 && canvas_height >= 1.0) {
            return None;
        }
        let zoom = 1.2_f64.powf(input.zoom_level());
        if !zoom.is_finite() || zoom <= 0.0 {
            return None;
        }
        let layout = environment::layout(
            Size::new(canvas_width, canvas_height),
            settings.viewport,
            settings.zoom.unwrap_or(1.0),
        );
        if !(layout.width >= 1.0 && layout.height >= 1.0) {
            return None;
        }
        let expected_viewport = settings
            .viewport
            .map_or((canvas_width / zoom, canvas_height / zoom), |viewport| {
                (f64::from(viewport.width), f64::from(viewport.height))
            });
        Some(Self {
            generation,
            inputs: page.input_count(),
            loads: page.loads(),
            address: page.address(),
            environment: page.environment().generation(),
            layout,
            zoom,
            bounds: page.bounds(),
            picture: page.picture_size(),
            expected_viewport,
        })
    }

    fn stable(
        &self,
        request: &Request,
        page: &Rc<PanelPage>,
        control: &TabControl,
        input: &CefInput<'_>,
        cx: &AsyncApp,
    ) -> bool {
        !request.expired()
            && !control.closed.get()
            && control.uncertain.get().is_none()
            && control.busy.get()
            && control.mutation.get()
            && page.loads() == self.loads
            && page.address() == self.address
            && page.input_count() == self.inputs
            && control.generation.get() == self.generation
            && page.environment().generation() == self.environment
            && page.environment().is_settled()
            && page.environment().pending().is_none()
            && page.bounds() == self.bounds
            && (self.bounds.2 >= 1.0 && self.bounds.3 >= 1.0 || page.picture_size() == self.picture)
            && (1.2_f64.powf(input.zoom_level()) - self.zoom).abs() < 1e-9
            && input.ensure_current().is_ok()
            && same_tab(page, request, cx)
    }

    fn after(
        &self,
        request: &Request,
        page: &Rc<PanelPage>,
        control: &TabControl,
        input: &CefInput<'_>,
        cx: &AsyncApp,
    ) -> bool {
        !request.expired()
            && !control.closed.get()
            && page.loads() == self.loads
            && page.address() == self.address
            && page.input_count() == self.inputs
            && control.generation.get() == self.generation
            && input.ensure_current().is_ok()
            && same_tab(page, request, cx)
    }

    fn map_point(
        &self,
        x: f64,
        y: f64,
        viewport: Option<environment::Viewport>,
    ) -> Option<(f64, f64)> {
        let (x, y) = if viewport.is_some() {
            self.layout.to_window(x, y)
        } else {
            (x * self.zoom, y * self.zoom)
        };
        (x.is_finite() && y.is_finite()).then_some((x, y))
    }
}

fn validate_target(
    target: &Value,
    spec: &Validated,
    expected_viewport: (f64, f64),
) -> Result<(f64, f64), String> {
    if target["status"] != "done" {
        return Err(target_reason(target));
    }
    let (x, y) = target_point(target, spec)?;
    let (expected_width, expected_height) = expected_viewport;
    let viewport_width = target["viewportWidth"].as_f64().unwrap_or(0.0);
    let viewport_height = target["viewportHeight"].as_f64().unwrap_or(0.0);
    if (viewport_width - expected_width).abs() > 2.0
        || (viewport_height - expected_height).abs() > 2.0
    {
        return Err(
            "The page viewport does not match the Browser's current layout; take a fresh snapshot."
                .to_owned(),
        );
    }
    Ok((x, y))
}

fn target_point(target: &Value, spec: &Validated) -> Result<(f64, f64), String> {
    let Some(css_x) = target["x"].as_f64() else {
        return Err("The native pointer target has no x coordinate.".to_owned());
    };
    let Some(css_y) = target["y"].as_f64() else {
        return Err("The native pointer target has no y coordinate.".to_owned());
    };
    let Some(viewport_width) = target["viewportWidth"].as_f64() else {
        return Err("The native pointer target has no viewport width.".to_owned());
    };
    let Some(viewport_height) = target["viewportHeight"].as_f64() else {
        return Err("The native pointer target has no viewport height.".to_owned());
    };
    if !css_x.is_finite()
        || !css_y.is_finite()
        || !viewport_width.is_finite()
        || !viewport_height.is_finite()
        || viewport_width <= 0.0
        || viewport_height <= 0.0
        || viewport_width > 16_384.0
        || viewport_height > 16_384.0
        || css_x < 0.0
        || css_y < 0.0
        || css_x >= viewport_width
        || css_y >= viewport_height
    {
        return Err("The native pointer target is outside the top-frame viewport.".to_owned());
    }
    if target["hit"].as_bool() != Some(true) {
        return Err("The native pointer target is covered or outside the viewport.".to_owned());
    }
    if spec.kind == Kind::Click
        && (target["protected"].as_bool() == Some(true)
            || matches!(&spec.target, Target::Reference(_))
                && (target["width"].as_f64().unwrap_or(0.0) <= 0.0
                    || target["height"].as_f64().unwrap_or(0.0) <= 0.0))
    {
        return Err("The native pointer target is protected or has no visible box.".to_owned());
    }
    Ok((css_x, css_y))
}

struct Run<'a> {
    request: &'a Request,
    page: &'a Rc<PanelPage>,
    control: &'a Rc<TabControl>,
    input: CefInput<'a>,
    state: PageState,
    cx: &'a AsyncApp,
}

fn same_tab(page: &Rc<PanelPage>, request: &Request, cx: &AsyncApp) -> bool {
    let Some(tab) = request.tab.as_deref() else {
        return false;
    };
    cx.update(|cx| {
        crate::web_panels::browser_tab_page(&request.thread, tab, cx)
            .is_some_and(|current| Rc::ptr_eq(&current, page))
    })
}

struct PageGate<'a> {
    request: &'a Request,
    control: &'a TabControl,
}

impl direct_input::Gate for PageGate<'_> {
    fn generation(&self) -> u64 {
        self.control.generation.get()
    }

    fn cancelled(&self) -> bool {
        self.request.cancelled.get()
            || self
                .request
                .client
                .as_ref()
                .and_then(|client| client.connected_session())
                != Some(self.request.session)
    }

    fn expired(&self) -> bool {
        super::millis() >= self.request.deadline
    }
}

/// Run the native pointer route after the parent's common ownership, expiry
/// and `Busy` gates. The caller owns the `Busy` guard; this function rechecks
/// the same page and never creates another one.
pub(crate) async fn dispatch(
    request: &Request,
    page: &Rc<PanelPage>,
    control: &Rc<TabControl>,
    spec: &Spec,
    cx: &AsyncApp,
) -> Value {
    let (spec, input, state) = match prepare(request, page, control, spec, cx) {
        Ok(prepared) => prepared,
        Err(reason) => return denied(&reason),
    };
    let run = Run {
        request,
        page,
        control,
        input,
        state,
        cx,
    };
    let world = match run.ensure_world().await {
        Ok(world) => world,
        Err(reason) => return denied(&reason),
    };
    let target = match run.target_geometry(&spec, world).await {
        Ok(point) => point,
        Err(reason) => return denied(&reason),
    };
    run.dispatch_input(&spec, target)
}

/// The typed `file_offer` command's native route. It resolves exactly one
/// fresh file-input ref through the existing ownership, viewport, stability
/// and hit-target gates, then arms the short-lived offer capability and sends
/// the same native left click a person's picker would receive. `arm` is called
/// only after the second target query, immediately before the click.
pub(crate) async fn dispatch_file_offer<F>(
    request: &Request,
    page: &Rc<PanelPage>,
    control: &Rc<TabControl>,
    reference: &str,
    cx: &AsyncApp,
    arm: F,
) -> Value
where
    F: FnOnce(bool, super::file_chooser_witness::Target) -> Result<(), String>,
{
    let spec = Spec {
        kind: Kind::Click,
        x: None,
        y: None,
        reference: Some(reference.to_owned()),
        button: None,
        count: None,
        modifiers: Vec::new(),
        delta_x: 0.0,
        delta_y: 0.0,
    };
    let (spec, input, state) = match prepare(request, page, control, &spec, cx) {
        Ok(prepared) => prepared,
        Err(reason) => return denied(&reason),
    };
    let run = Run {
        request,
        page,
        control,
        input,
        state,
        cx,
    };
    let world = match run.ensure_world().await {
        Ok(world) => world,
        Err(reason) => return denied(&reason),
    };
    let (host_x, host_y, css_x, css_y, multiple) =
        match run.file_target_geometry(&spec, world).await {
            Ok(point) => point,
            Err(reason) => return denied(&reason),
        };
    let remaining = request.deadline.saturating_sub(super::millis());
    let target = match super::file_chooser_witness::prepare(page, css_x, css_y, remaining, cx).await
    {
        Ok(target) => target,
        Err(reason) => return denied(&reason),
    };
    // The passive DOM hit test and the two DevTools round trips took time.
    // Resolve the exact snapshot reference once more, immediately before the
    // arm and click: a replacement or move here would otherwise change the
    // element under the same viewport point.
    let after = match run.query_file_target(reference, world).await {
        Ok(target) => target,
        Err(reason) => return denied(&reason),
    };
    let (after_x, after_y) = match validate_target(&after, &spec, run.state.expected_viewport) {
        Ok(point) => point,
        Err(reason) => return denied(&reason),
    };
    let after_multiple = after["multiple"].as_bool() == Some(true);
    if (after_x - css_x).abs() > 1.0 || (after_y - css_y).abs() > 1.0 || after_multiple != multiple
    {
        return denied("The file input changed after its browser identity was resolved.");
    }
    if super::blocked(control, page) || !run.state.stable(request, page, control, &run.input, cx) {
        return denied("The tab changed before the file offer.");
    }
    if let Err(reason) = arm(multiple, target) {
        return denied(&reason);
    }
    run.dispatch_input(&spec, (host_x, host_y))
}

fn prepare<'a>(
    request: &'a Request,
    page: &'a Rc<PanelPage>,
    control: &'a Rc<TabControl>,
    spec: &Spec,
    cx: &'a AsyncApp,
) -> Result<(Validated, CefInput<'a>, PageState), String> {
    let spec = spec.validate()?;
    if !control.busy.get() || !control.mutation.get() {
        return Err("native pointer requires the Browser mutation guard".to_owned());
    }
    if request.expired() || control.closed.get() || super::blocked(control, page) {
        return Err("The user is using this tab or has taken control.".to_owned());
    }
    if control.uncertain.get().is_some() {
        return Err(
            "A previous action is unconfirmed. Reload this tab before changing it again."
                .to_owned(),
        );
    }
    if page.loading() || !super::web_url(&page.address()) {
        return Err("Wait for the HTTP(S) page to finish loading.".to_owned());
    }
    if page
        .environment()
        .settings()
        .viewport
        .is_some_and(|viewport| viewport.touch_enabled())
    {
        return Err(
            "Native pointer input does not support the current touch or mobile emulation."
                .to_owned(),
        );
    }
    let generation = control.generation.get();
    let input = CefInput::new(page, generation)?;
    let state = PageState::new(page, &input, generation).ok_or_else(|| {
        "The Browser viewport or zoom cannot represent native pointer coordinates.".to_owned()
    })?;
    if (state.layout.zoom - state.zoom).abs() > 1e-6 {
        return Err(
            "Native pointer input does not support the current zoom or emulation scale.".to_owned(),
        );
    }
    if super::blocked(control, page) || !state.stable(request, page, control, &input, cx) {
        return Err("The tab changed before native pointer dispatch.".to_owned());
    }
    Ok((spec, input, state))
}

impl Run<'_> {
    async fn ensure_world(&self) -> Result<i64, String> {
        let control = self.control;
        let state = &self.state;
        let world = match control
            .world
            .get()
            .filter(|(loads, _)| *loads == state.loads)
        {
            Some((_, world)) => world,
            None => {
                let Some(world) = super::create_world(self.page, self.cx).await else {
                    return Err("The page's execution context is unavailable.".to_owned());
                };
                if super::blocked(control, self.page)
                    || !state.stable(self.request, self.page, control, &self.input, self.cx)
                {
                    return Err("The tab changed before native pointer dispatch.".to_owned());
                }
                if super::eval(self.page, world, super::SCRIPT, self.cx)
                    .await
                    .is_none()
                {
                    control.world.set(None);
                    return Err("The page's execution context closed.".to_owned());
                }
                control.world.set(Some((state.loads, world)));
                world
            }
        };
        if super::blocked(control, self.page)
            || !state.stable(self.request, self.page, control, &self.input, self.cx)
        {
            return Err("The tab changed before native pointer dispatch.".to_owned());
        }
        if !super::known_document(self.page, self.cx).await {
            return Err(
                "The page has a closed component or its document could not be safely inspected."
                    .to_owned(),
            );
        }
        if super::blocked(control, self.page)
            || !state.stable(self.request, self.page, control, &self.input, self.cx)
        {
            return Err("The tab changed before native pointer dispatch.".to_owned());
        }
        Ok(world)
    }

    async fn query_target(
        &self,
        spec: &Validated,
        world: i64,
        arm_click: bool,
    ) -> Result<Value, String> {
        let mut query = json!({
            "action": "native_pointer_target",
            "epoch": self.state.generation,
            "deadline": self.request.deadline,
            "kind": spec.kind.name(),
        });
        match &spec.target {
            Target::Reference(reference) => query["ref"] = json!(reference),
            Target::Point(x, y) => {
                query["x"] = json!(x);
                query["y"] = json!(y);
            }
        }
        if arm_click && spec.kind == Kind::Click {
            query["clicks"] = json!(spec.count);
        }
        let call = format!("globalThis.threadbearDirect?.({query}) ?? null");
        let target = super::eval(self.page, world, &call, self.cx)
            .await
            .filter(|value| value.is_object());
        match target {
            Some(target) => Ok(target),
            None => {
                self.control.world.set(None);
                Err("The page did not answer the native pointer target query.".to_owned())
            }
        }
    }

    async fn target_geometry(&self, spec: &Validated, world: i64) -> Result<(f64, f64), String> {
        let control = self.control;
        let state = &self.state;
        let first = self.query_target(spec, world, false).await?;
        let (first_x, first_y) = validate_target(&first, spec, state.expected_viewport)?;
        if super::blocked(control, self.page)
            || !state.stable(self.request, self.page, control, &self.input, self.cx)
        {
            return Err("The tab changed while resolving the native pointer target.".to_owned());
        }

        // A page can move or cover the target while the first query is in
        // flight. Resolve it once more immediately before the native event and
        // require the same point and viewport; this is the hit-target recheck
        // around the asynchronous query.
        let second = self.query_target(spec, world, true).await?;
        let (css_x, css_y) = validate_target(&second, spec, state.expected_viewport)?;
        if (css_x - first_x).abs() > 1.0 || (css_y - first_y).abs() > 1.0 {
            return Err("The native pointer target moved; take a fresh snapshot.".to_owned());
        }
        if super::blocked(control, self.page)
            || !state.stable(self.request, self.page, control, &self.input, self.cx)
        {
            return Err("The tab changed before native pointer dispatch.".to_owned());
        }
        let settings = self.page.environment().settings();
        let Some((host_x, host_y)) = state.map_point(css_x, css_y, settings.viewport) else {
            return Err(
                "The native pointer coordinate could not be mapped to the Browser view.".to_owned(),
            );
        };
        let (canvas_width, canvas_height) = self.input.canvas();
        if host_x < 0.0 || host_y < 0.0 || host_x >= canvas_width || host_y >= canvas_height {
            return Err("The native pointer coordinate is outside the Browser view.".to_owned());
        }
        if super::blocked(control, self.page)
            || !state.stable(self.request, self.page, control, &self.input, self.cx)
        {
            return Err("The tab changed before native pointer dispatch.".to_owned());
        }
        Ok((host_x, host_y))
    }

    async fn query_file_target(&self, reference: &str, world: i64) -> Result<Value, String> {
        let query = json!({
            "action": "file_offer_target",
            "epoch": self.state.generation,
            "deadline": self.request.deadline,
            "ref": reference,
        });
        let call = format!("globalThis.threadbearDirect?.({query}) ?? null");
        let target = super::eval(self.page, world, &call, self.cx)
            .await
            .filter(|value| value.is_object());
        match target {
            Some(target) => Ok(target),
            None => {
                self.control.world.set(None);
                Err("The page did not answer the file offer target query.".to_owned())
            }
        }
    }

    async fn file_target_geometry(
        &self,
        spec: &Validated,
        world: i64,
    ) -> Result<(f64, f64, f64, f64, bool), String> {
        let Target::Reference(reference) = &spec.target else {
            return Err("A file offer needs one snapshot reference.".to_owned());
        };
        let control = self.control;
        let state = &self.state;
        let first = self.query_file_target(reference, world).await?;
        let (first_x, first_y) = validate_target(&first, spec, state.expected_viewport)?;
        if super::blocked(control, self.page)
            || !state.stable(self.request, self.page, control, &self.input, self.cx)
        {
            return Err("The tab changed while resolving the file offer target.".to_owned());
        }
        let second = self.query_file_target(reference, world).await?;
        let (css_x, css_y) = validate_target(&second, spec, state.expected_viewport)?;
        if (css_x - first_x).abs() > 1.0 || (css_y - first_y).abs() > 1.0 {
            return Err("The file offer target moved; take a fresh snapshot.".to_owned());
        }
        let multiple = second["multiple"].as_bool() == Some(true);
        if super::blocked(control, self.page)
            || !state.stable(self.request, self.page, control, &self.input, self.cx)
        {
            return Err("The tab changed before the file offer.".to_owned());
        }
        let settings = self.page.environment().settings();
        let Some((host_x, host_y)) = state.map_point(css_x, css_y, settings.viewport) else {
            return Err(
                "The file offer coordinate could not be mapped to the Browser view.".to_owned(),
            );
        };
        let (canvas_width, canvas_height) = self.input.canvas();
        if host_x < 0.0 || host_y < 0.0 || host_x >= canvas_width || host_y >= canvas_height {
            return Err("The file offer coordinate is outside the Browser view.".to_owned());
        }
        if super::blocked(control, self.page)
            || !state.stable(self.request, self.page, control, &self.input, self.cx)
        {
            return Err("The tab changed before the file offer.".to_owned());
        }
        Ok((host_x, host_y, css_x, css_y, multiple))
    }

    fn dispatch_input(&self, spec: &Validated, (host_x, host_y): (f64, f64)) -> Value {
        let point = match direct_input::CssPoint::new(host_x, host_y) {
            Ok(point) => point,
            Err(reason) => return denied(&reason),
        };
        let gate = PageGate {
            request: self.request,
            control: self.control,
        };
        self.page.begin_direct_action();
        let receipt = match spec.kind {
            Kind::Click => {
                let click = match direct_input::Click::new(
                    point,
                    spec.button,
                    spec.count,
                    spec.modifiers,
                ) {
                    Ok(click) => click,
                    Err(reason) => return denied(&reason),
                };
                self.input.click(&gate, click)
            }
            Kind::Hover => self.input.hover(
                &gate,
                direct_input::Hover {
                    point,
                    modifiers: spec.modifiers,
                },
            ),
            Kind::Wheel => return denied("Native wheel input is unavailable."),
        };
        let stable_after =
            self.state
                .after(self.request, self.page, self.control, &self.input, self.cx);
        match receipt.status {
            direct_input::ReceiptStatus::Done if stable_after => json!({"status":"done"}),
            direct_input::ReceiptStatus::Done => {
                mark_uncertain(self.control, &self.state, self.page);
                unknown("The page changed after native pointer dispatch.")
            }
            direct_input::ReceiptStatus::NotExecuted => denied(
                receipt
                    .reason
                    .as_deref()
                    .unwrap_or("The native pointer action was not sent."),
            ),
            direct_input::ReceiptStatus::Partial | direct_input::ReceiptStatus::OutcomeUnknown => {
                mark_uncertain(self.control, &self.state, self.page);
                let reason = receipt.reason.as_deref().unwrap_or(
                    "The native pointer action may have reached the page but did not confirm.",
                );
                unknown(reason)
            }
        }
    }
}

fn mark_uncertain(control: &TabControl, state: &PageState, page: &PanelPage) {
    if control.generation.get() == state.generation && page.loads() == state.loads {
        control.uncertain.set(Some(state.loads));
    }
}

fn target_reason(target: &Value) -> String {
    super::limited(
        target["reason"]
            .as_str()
            .unwrap_or("The page refused the native pointer target."),
        400,
    )
}

fn denied(reason: &str) -> Value {
    super::denied(&super::limited(reason, 400))
}

fn unknown(reason: &str) -> Value {
    json!({"status":"outcome_unknown","reason":super::limited(reason, 400)})
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec(kind: Kind) -> Spec {
        Spec {
            kind,
            x: Some(10.0),
            y: Some(20.0),
            reference: None,
            button: None,
            count: None,
            modifiers: Vec::new(),
            delta_x: 0.0,
            delta_y: 0.0,
        }
    }

    #[test]
    fn exactly_one_target_is_required() {
        let mut both = spec(Kind::Click);
        both.reference = Some("abc:0".to_owned());
        assert!(both.validate().is_err());
        let mut neither = spec(Kind::Hover);
        neither.x = None;
        neither.y = None;
        assert!(neither.validate().is_err());
        let mut half = spec(Kind::Click);
        half.y = None;
        assert!(half.validate().is_err());
    }

    #[test]
    fn click_is_left_only_and_not_control_click() {
        let mut right = spec(Kind::Click);
        right.button = Some("right".to_owned());
        assert!(right.validate().is_err());
        let mut control = spec(Kind::Click);
        control.modifiers = vec!["control".to_owned()];
        assert!(control.validate().is_err());
        let mut click = spec(Kind::Click);
        click.count = Some(3);
        assert!(click.validate().is_ok());
    }

    #[test]
    fn a_hover_cannot_click_and_native_wheel_is_rejected() {
        let mut hover = spec(Kind::Hover);
        hover.button = Some("left".to_owned());
        assert!(hover.validate().is_err());
        let mut wheel = spec(Kind::Wheel);
        wheel.delta_y = 100.0;
        assert!(wheel.validate().is_err());
        wheel.delta_y = 0.0;
        assert!(wheel.validate().is_err());
        wheel.delta_y = 4000.0;
        assert!(wheel.validate().is_err());
    }

    #[test]
    fn reference_and_viewport_coordinates_are_not_mixed() {
        let mut refspec = spec(Kind::Click);
        refspec.x = None;
        refspec.y = None;
        refspec.reference = Some("abc:0".to_owned());
        assert!(refspec.validate().is_ok());
        refspec.x = Some(1.0);
        refspec.y = Some(2.0);
        assert!(refspec.validate().is_err());
    }
}

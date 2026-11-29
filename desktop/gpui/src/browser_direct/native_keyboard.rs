// Typed native keyboard input for one already-owned Browser tab.
//
// This adapter is deliberately narrow: one bounded committed-text insertion,
// or one page-only key chord. It reuses the existing `browser_direct`
// ownership, current-document, expiry, world and busy gates, then sends CEF
// key events to the exact `PanelPage` through `CefInput`. It never moves the
// desktop pointer, changes AppKit focus, reads the clipboard, opens an
// external app, runs a browser command, or posts an OS key event.
//
// The target must be an existing isolated-world reference to an editable
// `<input>`/`<textarea>` or a contenteditable element that is already focused,
// visible, enabled, and not protected. The adapter asks the existing
// `inspect_elements` route for those facts twice, around the asynchronous
// gap, and refuses if the same exact target is not focused both times.
//
// Reused decisions from the W02 planner (`desktop/web/src/mac/panel/direct_input.rs`):
//
// - T3 Code `c2fcbd79523e0731a6d0ed354c3ec1e36713bb88`,
//   `apps/server/src/preview/ServerBrowserPage.ts`: `focusTextTarget` (an
//   enabled, focused editable target), `typeKeys` (ordinary keys for text,
//   text insertion for line breaks, a delivered count on a deadline), and
//   `press` (one key chord).
// - Orca `1d0435cbba5ac4665fe71b2db2e3486fb2920005`,
//   `src/main/browser/cdp/input/guest-direct-key-input.ts` and
//   `guest-key-event-plan.ts`: page-only key runs, Enter's character event,
//   modifier state, and native edit commands rather than OS keys.
//
// CEF's windowed `send_key_event` is the page path. Its IME and drag-target
// methods are windowless-only, so committed Unicode is sent as `KEYEVENT_CHAR`
// events, not an IME composition. Real IME (composing text, underlines, a
// multi-character commit) remains outside this command.
//
// The desktop Browser command registers this module and routes its `Busy`
// path here. The runner/MCP protocol shape, capability advertisement and
// signed CEF fixture remain parent-owned. This adapter adds no second
// registry: it uses `TabControl::world`, the page's loads/address/input
// counters, and the existing isolated-world refs.

use super::AsyncApp;
use super::{Request, TabControl};
use serde::Deserialize;
use serde_json::{json, Value};
use std::rc::Rc;
use threadbear_web::{environment, CefInput, PanelPage};

/// A committed-text request is bounded before it reaches CEF. The limit is in
/// Unicode scalar values, not UTF-16 units.
pub(crate) const MAX_TEXT_CHARS: usize = 4_000;
/// The existing snapshot reference format. This is the same bound the
/// control.js registry and the native pointer route use.
pub(crate) const MAX_REF_BYTES: usize = 80;
const MAX_MODIFIERS: usize = 1;

/// The public JSON shape, flattened into the parent's `Command`.
///
/// Exactly one of `text` or `key` is present. `ref` is always required.
/// `text` takes no modifiers. `key` is the one supported page chord: `Enter`,
/// optionally with Shift. No other key or modifier is accepted.
#[derive(Clone, Debug, Deserialize)]
pub(crate) struct Spec {
    #[serde(rename = "ref")]
    pub reference: String,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub key: Option<String>,
    #[serde(default)]
    pub modifiers: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum Action {
    Text(String),
    Chord { key: &'static str, modifiers: u32 },
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Validated {
    reference: String,
    action: Action,
}

impl Spec {
    fn validate(&self) -> Result<Validated, String> {
        let reference = validate_reference(&self.reference)?;
        if self.modifiers.len() > MAX_MODIFIERS {
            return Err("native_keyboard takes at most one Shift modifier".to_owned());
        }
        let action = match (&self.text, &self.key) {
            (Some(text), None) => {
                if !self.modifiers.is_empty() {
                    return Err("text insertion takes no modifiers".to_owned());
                }
                Action::Text(validate_text(text)?)
            }
            (None, Some(key)) => {
                let (key, modifiers) = validate_chord(key, &self.modifiers)?;
                Action::Chord { key, modifiers }
            }
            (Some(_), Some(_)) => {
                return Err(
                    "native_keyboard takes committed text or one key chord, not both".to_owned(),
                )
            }
            (None, None) => {
                return Err("native_keyboard needs committed text or one key chord".to_owned())
            }
        };
        Ok(Validated { reference, action })
    }
}

fn validate_reference(reference: &str) -> Result<String, String> {
    if reference.is_empty()
        || reference.len() > MAX_REF_BYTES
        || reference.chars().any(char::is_control)
        || !reference
            .chars()
            .next()
            .is_some_and(|first| first.is_ascii_alphanumeric())
        || !reference
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '_' | '.' | ':' | '-'))
    {
        return Err("the native keyboard reference is malformed; take a fresh snapshot".to_owned());
    }
    Ok(reference.to_owned())
}

fn validate_text(text: &str) -> Result<String, String> {
    if text.is_empty() {
        return Err("native_keyboard committed text is empty".to_owned());
    }
    if text.chars().count() > MAX_TEXT_CHARS {
        return Err(format!(
            "native_keyboard committed text is longer than {MAX_TEXT_CHARS} characters"
        ));
    }
    for character in text.chars() {
        if matches!(character, '\r' | '\n') {
            continue;
        }
        if character.is_control() {
            return Err(
                "native_keyboard text contains a control character; tabs and IME composition are separate paths"
                    .to_owned(),
            );
        }
    }
    Ok(text.to_owned())
}

fn validate_chord(key: &str, modifiers: &[String]) -> Result<(&'static str, u32), String> {
    let key = canonical_chord_key(key)?;
    let mut bits = 0;
    for name in modifiers {
        let bit = threadbear_web::direct_input::modifier(name)?;
        if bit != threadbear_web::direct_input::MODIFIER_SHIFT {
            return Err(
                "only Shift may accompany the supported page key chord; Control, Alt and Meta are outside this route"
                    .to_owned(),
            );
        }
        bits |= bit;
    }
    Ok((key, bits))
}

/// The one supported page chord. No Tab, Escape, function, media, browser,
/// printable-text or navigation key is accepted here; text goes through
/// `text`.
fn canonical_chord_key(key: &str) -> Result<&'static str, String> {
    match key.to_ascii_lowercase().as_str() {
        "enter" | "return" => Ok("Enter"),
        "tab" | "escape" | "esc" => Err(
            "Tab and Escape can leave the page or reach app/browser focus, so this route refuses them"
                .to_owned(),
        ),
        _ => Err(format!(
            "{key:?} is not the supported page key chord; only Enter, optionally with Shift, is supported"
        )),
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct FocusFacts {
    private: bool,
    focused: bool,
    editable: bool,
    visible: bool,
}

impl FocusFacts {
    fn validated(self) -> Result<Self, String> {
        if self.private {
            return Err("the focused editor is protected; nothing was typed".to_owned());
        }
        if !self.focused {
            return Err(
                "the target is not the focused editor; focus it in the page first".to_owned(),
            );
        }
        if !self.editable {
            return Err(
                "the target is not an editable text field or contenteditable; nothing was typed"
                    .to_owned(),
            );
        }
        if !self.visible {
            return Err("the focused editor is not visible; nothing was typed".to_owned());
        }
        Ok(self)
    }
}

/// One fixed isolated-world expression, not arbitrary page evaluation. It only
/// asks the existing `inspect_elements` predicate for the exact ref, so the
/// ref registry, admission, protection and closed-shadow rules stay in the
/// existing route.
fn focus_expression(reference: &str, epoch: u64) -> String {
    let reference = serde_json::to_string(reference).unwrap_or_else(|_| "null".to_owned());
    format!(
        r#"(() => {{
  const q = (what) => globalThis.threadbearDirect?.({{
    action: "inspect_elements",
    epoch: {epoch},
    options: {{ operation: "is", ref: {reference}, what }}
  }}) ?? null;
  return {{ private: q("private"), focused: q("focused"), editable: q("editable"), visible: q("visible") }};
}})()"#
    )
}

fn focus_facts(value: &Value) -> Result<FocusFacts, String> {
    if value.get("status").and_then(Value::as_str) == Some("not_executed") {
        let reason = value
            .get("reason")
            .and_then(Value::as_str)
            .unwrap_or("the page could not inspect the focused editor");
        return Err(format!(
            "the page refused the native keyboard focus check: {}",
            super::limited(reason, 400)
        ));
    }
    Ok(FocusFacts {
        private: predicate(value, "private")?,
        focused: predicate(value, "focused")?,
        editable: predicate(value, "editable")?,
        visible: predicate(value, "visible")?,
    })
}

fn predicate(value: &Value, name: &str) -> Result<bool, String> {
    let Some(item) = value.get(name).and_then(Value::as_object) else {
        return Err(format!(
            "the page did not return the {name} keyboard focus check"
        ));
    };
    if item.get("status").and_then(Value::as_str) != Some("done") {
        let reason = item
            .get("reason")
            .and_then(Value::as_str)
            .unwrap_or("the keyboard focus check was refused");
        return Err(format!(
            "the keyboard focus check failed: {}",
            super::limited(reason, 400)
        ));
    }
    item.get("matched")
        .and_then(Value::as_bool)
        .ok_or_else(|| format!("the page returned no {name} keyboard focus result"))
}

struct PageState {
    generation: u64,
    inputs: u64,
    loads: u32,
    address: String,
    environment: environment::Generation,
}

impl PageState {
    fn new(page: &PanelPage, generation: u64) -> Self {
        Self {
            generation,
            inputs: page.input_count(),
            loads: page.loads(),
            address: page.address(),
            environment: page.environment().generation(),
        }
    }

    /// The full pre-dispatch check. It includes the page environment and the
    /// existing busy/mutation claim, but not `blocked`: the caller checks the
    /// person's ownership separately before each event.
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
            && input.ensure_current().is_ok()
            && same_tab(page, request, cx)
    }

    /// The post-dispatch check only covers document/ownership identity. A
    /// successful key can focus the page or repaint it, which must not turn a
    /// delivered key into a false `outcome_unknown`.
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

impl threadbear_web::direct_input::Gate for PageGate<'_> {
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

/// Run the native keyboard route after the parent's common ownership, expiry
/// and `Busy` gates. The caller owns the `Busy` guard; this function rechecks
/// the same page and never creates another one.
pub(crate) async fn dispatch(
    request: &Request,
    page: &Rc<PanelPage>,
    control: &Rc<TabControl>,
    spec: &Spec,
    cx: &AsyncApp,
) -> Value {
    let (action, input, state) = match prepare(request, page, control, spec, cx) {
        Ok(prepared) => prepared,
        Err(reason) => return denied(&reason),
    };
    let run = Run {
        request,
        page,
        control,
        input,
        state,
        action,
        cx,
    };
    let world = match run.ensure_world().await {
        Ok(world) => world,
        Err(reason) => return denied(&reason),
    };
    if let Err(reason) = run.verify_focus(world).await {
        return denied(&reason);
    }
    if !run.owned() {
        return denied("The tab changed before native keyboard dispatch.");
    }
    run.dispatch_input()
}

fn guard_refusal(
    busy: bool,
    mutation: bool,
    expired: bool,
    closed: bool,
    blocked: bool,
    uncertain: bool,
) -> Option<&'static str> {
    if !busy || !mutation {
        return Some("native keyboard requires the Browser mutation guard");
    }
    if expired || closed || blocked {
        return Some("The user is using this tab or has taken control.");
    }
    if uncertain {
        return Some("A previous action is unconfirmed. Reload this tab before typing again.");
    }
    None
}

fn prepare<'a>(
    request: &'a Request,
    page: &'a Rc<PanelPage>,
    control: &'a Rc<TabControl>,
    spec: &Spec,
    cx: &'a AsyncApp,
) -> Result<(Validated, CefInput<'a>, PageState), String> {
    let action = spec.validate()?;
    let (inputs, loads, address) = (page.input_count(), page.loads(), page.address());
    if let Some(reason) = guard_refusal(
        control.busy.get(),
        control.mutation.get(),
        request.expired(),
        control.closed.get(),
        super::blocked(control, page),
        control.uncertain.get().is_some(),
    ) {
        return Err(reason.to_owned());
    }
    if page.loading() || !super::web_url(&page.address()) {
        return Err("Wait for the HTTP(S) page to finish loading.".to_owned());
    }
    let generation = control.generation.get();
    let input = CefInput::new_keyboard(page, generation)?;
    if page.input_count() != inputs
        || page.loads() != loads
        || page.address() != address
        || control.generation.get() != generation
    {
        return Err("The tab changed before native keyboard dispatch.".to_owned());
    }
    let state = PageState::new(page, generation);
    if !state.stable(request, page, control, &input, cx) {
        return Err("The tab changed before native keyboard dispatch.".to_owned());
    }
    Ok((action, input, state))
}

struct Run<'a> {
    request: &'a Request,
    page: &'a Rc<PanelPage>,
    control: &'a Rc<TabControl>,
    input: CefInput<'a>,
    state: PageState,
    action: Validated,
    cx: &'a AsyncApp,
}

impl Run<'_> {
    fn owned(&self) -> bool {
        !super::blocked(self.control, self.page)
            && self
                .state
                .stable(self.request, self.page, self.control, &self.input, self.cx)
    }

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
                if !self.owned() {
                    return Err("The tab changed before native keyboard dispatch.".to_owned());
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
        if !self.owned() {
            return Err("The tab changed before native keyboard dispatch.".to_owned());
        }
        if !super::known_document(self.page, self.cx).await {
            return Err(
                "The page has a closed component or its document could not be safely inspected."
                    .to_owned(),
            );
        }
        if !self.owned() {
            return Err("The tab changed before native keyboard dispatch.".to_owned());
        }
        Ok(world)
    }

    async fn query_focus(&self, world: i64) -> Result<FocusFacts, String> {
        let expression = focus_expression(&self.action.reference, self.state.generation);
        let value = super::eval(self.page, world, &expression, self.cx).await;
        let Some(value) = value.filter(Value::is_object) else {
            self.control.world.set(None);
            return Err("The page did not answer the native keyboard focus check.".to_owned());
        };
        focus_facts(&value)
    }

    async fn verify_focus(&self, world: i64) -> Result<FocusFacts, String> {
        let first = self.query_focus(world).await?.validated()?;
        if !self.owned() {
            return Err("The tab changed while checking native keyboard focus.".to_owned());
        }
        let second = self.query_focus(world).await?.validated()?;
        if first != second {
            return Err(
                "The focused editor changed while it was being checked; nothing was typed."
                    .to_owned(),
            );
        }
        if !self.owned() {
            return Err("The tab changed while checking native keyboard focus.".to_owned());
        }
        Ok(second)
    }

    fn dispatch_input(&self) -> Value {
        let gate = PageGate {
            request: self.request,
            control: self.control,
        };
        self.page.begin_direct_action();
        let mut keys = threadbear_web::direct_input::InputState::default();
        let receipt = match &self.action.action {
            Action::Text(text) => self.input.type_text(&gate, &mut keys, text),
            Action::Chord { modifiers, .. } => {
                self.input.press_enter(&gate, &mut keys, *modifiers != 0)
            }
        };

        // The CefInput methods already try a same-document release. If the
        // document/owner went away, tell CEF that capture is lost even when no
        // tracked key remains, then retry any key-up that was left behind.
        let document_changed = self.page.loads() != self.state.loads
            || self.page.address() != self.state.address
            || self.control.generation.get() != self.state.generation;
        if document_changed {
            let _ = keys.document_lost(&self.input);
        }
        if keys.held() {
            let _ = keys.release_all(&self.input);
        }
        if keys.held() {
            let _ = keys.document_lost(&self.input);
        }
        let stable_after =
            self.state
                .after(self.request, self.page, self.control, &self.input, self.cx);
        self.result(receipt, stable_after, keys.held())
    }

    fn result(
        &self,
        receipt: threadbear_web::direct_input::Receipt,
        stable_after: bool,
        held: bool,
    ) -> Value {
        let reason = receipt.reason.unwrap_or_else(|| {
            "The native keyboard action did not confirm on the same page.".to_owned()
        });
        match receipt_disposition(receipt.status, stable_after, held) {
            Disposition::Done => return json!({"status":"done"}),
            Disposition::NotExecuted => return denied(&reason),
            Disposition::Unknown => {}
        }
        if self.control.generation.get() == self.state.generation
            && self.page.loads() == self.state.loads
        {
            self.control.uncertain.set(Some(self.state.loads));
        }
        if held {
            return unknown(&format!(
                "{reason} A native key may still be held; reload this tab before typing again."
            ));
        }
        unknown(&reason)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Disposition {
    Done,
    NotExecuted,
    Unknown,
}

fn receipt_disposition(
    status: threadbear_web::direct_input::ReceiptStatus,
    stable_after: bool,
    held: bool,
) -> Disposition {
    use threadbear_web::direct_input::ReceiptStatus;

    match (status, stable_after, held) {
        (ReceiptStatus::NotExecuted, _, false) => Disposition::NotExecuted,
        (ReceiptStatus::Done, true, false) => Disposition::Done,
        _ => Disposition::Unknown,
    }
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

    fn spec(text: Option<&str>, key: Option<&str>, modifiers: &[&str]) -> Spec {
        Spec {
            reference: "id:0".to_owned(),
            text: text.map(str::to_owned),
            key: key.map(str::to_owned),
            modifiers: modifiers.iter().map(|name| (*name).to_owned()).collect(),
        }
    }

    #[test]
    fn committed_text_is_one_bounded_insertion() {
        let validated = spec(Some("one\ntwo"), None, &[])
            .validate()
            .expect("valid text");
        assert_eq!(validated.reference, "id:0");
        assert_eq!(validated.action, Action::Text("one\ntwo".to_owned()));
        assert!(spec(Some(""), None, &[]).validate().is_err());
        assert!(spec(Some("tab\there"), None, &[]).validate().is_err());
        assert!(spec(Some("nul\0here"), None, &[]).validate().is_err());
        assert!(spec(Some("too long"), None, &["shift"]).validate().is_err());
    }

    #[test]
    fn text_length_is_bounded_in_characters() {
        let at_limit = "a".repeat(MAX_TEXT_CHARS);
        assert!(spec(Some(&at_limit), None, &[]).validate().is_ok());
        let over = "a".repeat(MAX_TEXT_CHARS + 1);
        assert!(spec(Some(&over), None, &[]).validate().is_err());
        let unicode_at_limit = "é".repeat(MAX_TEXT_CHARS);
        assert_eq!(unicode_at_limit.chars().count(), MAX_TEXT_CHARS);
        assert!(spec(Some(&unicode_at_limit), None, &[]).validate().is_ok());
    }

    #[test]
    fn text_and_chord_are_exclusive() {
        assert!(spec(Some("hello"), Some("Enter"), &[]).validate().is_err());
        assert!(spec(None, None, &[]).validate().is_err());
    }

    #[test]
    fn the_supported_chord_is_page_only_and_shift_only() {
        let validated = spec(None, Some("Return"), &["Shift"])
            .validate()
            .expect("valid chord");
        assert_eq!(
            validated.action,
            Action::Chord {
                key: "Enter",
                modifiers: threadbear_web::direct_input::MODIFIER_SHIFT,
            }
        );
        assert!(spec(None, Some("Enter"), &[]).validate().is_ok());
        for key in [
            "Backspace",
            "Delete",
            "ArrowLeft",
            "Tab",
            "Escape",
            "F5",
            "Space",
            "a",
            "BrowserBack",
        ] {
            assert!(spec(None, Some(key), &[]).validate().is_err(), "{key}");
        }
        for modifier in ["control", "alt", "meta"] {
            assert!(spec(None, Some("Enter"), &[modifier]).validate().is_err());
        }
    }

    #[test]
    fn the_reference_is_the_existing_nonempty_bounded_ref() {
        assert!(spec(Some("x"), None, &[]).validate().is_ok());
        for reference in ["", " id:0", "id 0", "id/0"] {
            let mut candidate = spec(Some("x"), None, &[]);
            candidate.reference = reference.to_owned();
            assert!(candidate.validate().is_err(), "{reference:?}");
        }
        let mut too_long = spec(Some("x"), None, &[]);
        too_long.reference = "a".repeat(MAX_REF_BYTES + 1);
        assert!(too_long.validate().is_err());
    }

    #[test]
    fn focus_facts_require_private_focus_editability_and_visibility() {
        let good = FocusFacts {
            private: false,
            focused: true,
            editable: true,
            visible: true,
        };
        assert!(good.validated().is_ok());
        for facts in [
            FocusFacts {
                private: true,
                ..good
            },
            FocusFacts {
                focused: false,
                ..good
            },
            FocusFacts {
                editable: false,
                ..good
            },
            FocusFacts {
                visible: false,
                ..good
            },
        ] {
            assert!(facts.validated().is_err());
        }
    }

    #[test]
    fn the_focus_expression_is_a_fixed_existing_predicate() {
        let expression = focus_expression("id:0", 7);
        assert!(expression.contains("inspect_elements"));
        assert!(expression.contains("epoch: 7"));
        assert!(expression.contains("\"id:0\""));
        for fact in ["private", "focused", "editable", "visible"] {
            assert!(expression.contains(fact), "{fact}");
        }
    }

    #[test]
    fn focus_parsing_accepts_four_done_predicates() {
        let value = json!({
            "private": {"status":"done","what":"private","matched":false},
            "focused": {"status":"done","what":"focused","matched":true},
            "editable": {"status":"done","what":"editable","matched":true},
            "visible": {"status":"done","what":"visible","matched":true}
        });
        let facts = focus_facts(&value).expect("facts");
        assert_eq!(
            facts,
            FocusFacts {
                private: false,
                focused: true,
                editable: true,
                visible: true,
            }
        );
    }

    #[test]
    fn focus_parsing_refuses_a_renderer_error_or_missing_fact() {
        let refused = json!({
            "private": {"status":"not_executed","reason":"This field is protected and cannot be interrogated."}
        });
        assert!(focus_facts(&refused).is_err());
        let missing = json!({
            "private": {"status":"done","matched":false},
            "focused": {"status":"done","matched":true},
            "editable": {"status":"done","matched":true}
        });
        assert!(focus_facts(&missing).is_err());
    }

    #[test]
    fn a_top_level_inspection_refusal_is_surfaced() {
        let value =
            json!({"status":"not_executed","reason":"The page could not be inspected safely."});
        let reason = focus_facts(&value).expect_err("refused");
        assert!(reason.contains("could not be inspected safely"));
    }

    #[test]
    fn ownership_gate_refuses_before_any_page_call() {
        assert!(guard_refusal(true, true, false, false, false, false).is_none());
        for (busy, mutation, expired, closed, blocked, uncertain) in [
            (false, true, false, false, false, false),
            (true, false, false, false, false, false),
            (true, true, true, false, false, false),
            (true, true, false, true, false, false),
            (true, true, false, false, true, false),
            (true, true, false, false, false, true),
        ] {
            assert!(guard_refusal(busy, mutation, expired, closed, blocked, uncertain).is_some());
        }
    }

    #[test]
    fn receipts_never_turn_a_partial_or_unstable_send_into_done() {
        use threadbear_web::direct_input::ReceiptStatus;
        assert_eq!(
            receipt_disposition(ReceiptStatus::Done, true, false),
            Disposition::Done
        );
        for (status, stable, held) in [
            (ReceiptStatus::Done, false, false),
            (ReceiptStatus::Done, true, true),
            (ReceiptStatus::Partial, true, false),
            (ReceiptStatus::OutcomeUnknown, true, false),
            (ReceiptStatus::NotExecuted, true, true),
        ] {
            assert_eq!(
                receipt_disposition(status, stable, held),
                Disposition::Unknown
            );
        }
        assert_eq!(
            receipt_disposition(ReceiptStatus::NotExecuted, false, false),
            Disposition::NotExecuted
        );
    }

    #[test]
    fn a_protected_fact_refuses_before_focus() {
        let facts = FocusFacts {
            private: true,
            focused: false,
            editable: false,
            visible: false,
        };
        let reason = facts.validated().expect_err("protected");
        assert!(reason.contains("protected"));
    }
}

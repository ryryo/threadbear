// T3 Code's picker runs in the live page. GPUI owns the comment, so the site
// never receives the comment's keystrokes or its destination draft.

mod extensions;
mod geometry;
mod live;
mod placement;

use crate::highlights::{palette, SidePane};
use crate::push_button::PushButton;
use crate::style::px;
use extensions::{
    color_name, deserialize_markup, display_target, AnnotationExport, AnnotationMarkup, TargetKind,
    Tool, COLORS, FONT_SIZES, WIDTHS,
};
use geometry::clean_url;
use gpui_kit::component::input::{Enter, Escape, InputEvent, Textarea, TextareaState};
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _, Sizable as _, WindowExt as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use live::{Anchor, LivePicker, TextRequest};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::cell::Cell;
use std::rc::Rc;
use std::sync::atomic::{AtomicU64, Ordering};
use threadbear_core::reducer::ImageRef;
use threadbear_core::tr;

#[derive(Clone, Debug, Serialize)]
pub(crate) struct PageNote {
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub(crate) id: String,
    /// UTF-8 offset in the serialized draft. Older comments had no position.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) offset: Option<usize>,
    pub(crate) url: String,
    pub(crate) title: String,
    pub(crate) target: String,
    pub(crate) comment: String,
    pub(crate) image: Option<Value>,
    /// The confirmed drawing, kept beside the PNG for this draft only. It is
    /// never sent as page-comment display information and never replayed into
    /// a live page.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_markup"
    )]
    pub(crate) markup: Option<AnnotationMarkup>,
}

/// Read one note without letting a drawing from another document survive.
/// This is the only way a `PageNote` is deserialized, so a draft file, a held
/// message or an automation fixture all fail closed the same way.
#[derive(Deserialize)]
struct PageNoteWire {
    #[serde(default)]
    id: String,
    #[serde(default)]
    offset: Option<usize>,
    url: String,
    title: String,
    target: String,
    comment: String,
    image: Option<Value>,
    #[serde(default, deserialize_with = "deserialize_markup")]
    markup: Option<AnnotationMarkup>,
}

impl From<PageNoteWire> for PageNote {
    fn from(wire: PageNoteWire) -> Self {
        let mut note = Self {
            id: wire.id,
            offset: wire.offset,
            url: wire.url,
            title: wire.title,
            target: wire.target,
            comment: wire.comment,
            image: wire.image,
            markup: wire.markup,
        };
        if note
            .markup
            .as_ref()
            .is_some_and(|markup| !markup.valid_for(&note.url))
        {
            note.markup = None;
        }
        note
    }
}

impl<'de> Deserialize<'de> for PageNote {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        PageNoteWire::deserialize(deserializer).map(PageNote::from)
    }
}

impl PageNote {
    pub(crate) fn identify(&mut self) {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        if self.id.is_empty() {
            self.id = format!(
                "page-comment-{}-{}",
                crate::now_ms(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            );
        }
    }

    pub(crate) fn label(&self) -> String {
        threadbear_core::page_comments::label(&self.comment, &self.title)
            .unwrap_or_else(|| tr!("Page comment").into())
    }

    pub(crate) fn image(&self) -> Option<ImageRef> {
        self.image.as_ref().and_then(ImageRef::decode)
    }

    pub(crate) fn words(&self) -> String {
        format!(
            "Page comment on {}\n{}\n{}\n{}",
            self.title, self.url, self.target, self.comment
        )
    }

    /// The saved drawing, only while it still belongs to this note's cleaned
    /// URL. A draft restored beside another document keeps its words and PNG.
    pub(crate) fn valid_markup(&self) -> Option<&AnnotationMarkup> {
        self.markup
            .as_ref()
            .filter(|markup| markup.valid_for(&self.url))
    }

    pub(crate) fn drawing_count(&self) -> usize {
        self.valid_markup()
            .map_or(0, AnnotationMarkup::drawing_count)
    }
}

pub(crate) struct Pick {
    thread: String,
    tab: String,
    control: Rc<crate::browser_direct::TabControl>,
    live: Rc<LivePicker>,
    loads: u32,
    address: String,
    title: String,
    ready: bool,
    element: bool,
    target: Option<String>,
    kind: TargetKind,
    tool: String,
    color: String,
    width: f32,
    font_size: f32,
    drawings: u32,
    shape_revision: u32,
    can_undo: bool,
    can_redo: bool,
    text_request: Option<TextRequest>,
    ignored_text: Option<u64>,
    text_submitting: bool,
    version: u32,
    prior_focus: Option<FocusHandle>,
    anchor: Option<Anchor>,
    editor: Rc<Cell<Option<Bounds<Pixels>>>>,
    comment: Entity<TextareaState>,
    _comment_events: Subscription,
    text_input: Entity<TextareaState>,
    _text_events: Subscription,
    phase: Phase,
}

enum Phase {
    Selecting,
    Attaching,
}

impl Pick {
    fn valid(&self, thread: &str, cx: &App) -> bool {
        self.thread == thread
            && !self.live.page.loading()
            && self.live.page.loads() == self.loads
            && self.live.page.address() == self.address
            && crate::web_panels::browser_tab_page(thread, &self.tab, cx)
                .is_some_and(|page| Rc::ptr_eq(&page, &self.live.page))
    }
}

impl Drop for Pick {
    fn drop(&mut self) {
        self.control.annotating.set(false);
        self.control.invalidate();
        if matches!(self.phase, Phase::Selecting) {
            self.live.stop();
        }
    }
}

/// AnnotationKeyboard.ts at T3 Code c2fcbd79523e accepts Control as well as
/// Command. The ordinary GPUI text area uses the platform's command key.
pub(crate) fn init(cx: &mut App) {
    cx.bind_keys([KeyBinding::new(
        "ctrl-enter",
        Enter {
            secondary: true,
            shift: false,
        },
        Some("BrowserNote"),
    )]);
}

impl SidePane {
    pub(crate) fn start_browser_note(
        &mut self,
        element: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(thread) = self.thread(cx) else {
            return;
        };
        let Some(tab) = crate::web_panels::browser_selected(&thread.id, cx)
            .and_then(|id| crate::web_panels::browser_tab(&thread.id, &id, cx))
        else {
            return;
        };
        let Some(page) =
            crate::web_panels::browser_tab_page(&thread.id, &tab.id, cx).filter(|p| !p.loading())
        else {
            return;
        };
        if tab.control.mutating() {
            self.browser_note_error = Some(tr!("The agent is using this Browser tab."));
            cx.notify();
            return;
        }
        self.browser_note_error = None;
        let comment = cx.new(|cx| {
            TextareaState::new(window, cx)
                .placeholder(tr!("Describe what to change"))
                .auto_grow(1, 4)
                .submit_on_enter(true)
        });
        let comment_events = cx.subscribe(&comment, |_, _, event, cx| {
            if matches!(event, InputEvent::Change) {
                cx.notify();
            }
        });
        let text_input = cx.new(|cx| {
            TextareaState::new(window, cx)
                .placeholder(tr!("Text on the page"))
                .auto_grow(1, 2)
                .submit_on_enter(true)
        });
        let text_events = cx.subscribe(&text_input, |this, _, event, cx| {
            if matches!(event, InputEvent::Change) {
                cx.notify();
            }
            if let InputEvent::PressEnter { shift, .. } = event {
                if !*shift {
                    this.submit_page_text(cx);
                }
            }
        });
        let live = Rc::new(LivePicker::new(page.clone()));
        tab.control.annotating.set(true);
        tab.control.invalidate();
        let control = tab.control.clone();
        self.browser_pick = Some(Pick {
            thread: thread.id,
            tab: tab.id,
            control: tab.control,
            loads: page.loads(),
            address: page.address(),
            title: page.title(),
            live: live.clone(),
            ready: false,
            element,
            target: None,
            kind: TargetKind::Element,
            tool: if element { "select" } else { "region" }.to_owned(),
            color: COLORS[0].0.to_owned(),
            width: WIDTHS[1],
            font_size: FONT_SIZES[1],
            drawings: 0,
            shape_revision: 0,
            can_undo: false,
            can_redo: false,
            text_request: None,
            ignored_text: None,
            text_submitting: false,
            version: 0,
            prior_focus: window.focused(cx),
            anchor: None,
            editor: Rc::new(Cell::new(None)),
            comment,
            _comment_events: comment_events,
            text_input,
            _text_events: text_events,
            phase: Phase::Selecting,
        });
        cx.spawn_in(window, async move |this, cx| {
            crate::browser_direct::clear_direct_highlights(&page, &control, cx).await;
            if !control.annotating.get() {
                return;
            }
            let ready = live.start(element, cx).await.is_some();
            let _ = this.update_in(cx, |this, _, cx| {
                let Some(pick) = this.pick_for(&live) else {
                    return;
                };
                if ready {
                    pick.ready = true;
                } else {
                    this.cancel_browser_note();
                    this.browser_note_error = Some(tr!("Couldn't start selection on this page."));
                }
                cx.notify();
            });
            if !ready {
                return;
            }

            while let Some(selection) = live.next().await {
                let updated = this.update_in(cx, |this, window, cx| {
                    let Some(pick) = this.pick_for(&live) else {
                        return false;
                    };
                    if !matches!(pick.phase, Phase::Selecting) {
                        return true;
                    }
                    let (target, kind) = selection
                        .label()
                        .map(|label| display_target(&label))
                        .map_or((None, TargetKind::Element), |(label, kind)| {
                            (Some(label), kind)
                        });
                    let page_size = pick.live.page.bounds();
                    let anchor = selection.anchor.filter(|anchor| anchor.valid());
                    let incoming_text = selection.text_request;
                    let text_request = incoming_text.filter(|request| {
                        request.valid(page_size.2, page_size.3)
                            && pick.ignored_text != Some(request.id)
                    });
                    if incoming_text.is_none() {
                        pick.ignored_text = None;
                    }
                    if text_request.is_some() {
                        pick.ignored_text = None;
                    }
                    let had_text = pick.text_request.is_some();
                    let previous_text = pick.text_request.map(|request| request.id);
                    pick.anchor = anchor;
                    pick.tool = selection.tool.clone();
                    pick.drawings = selection.shape_count;
                    pick.shape_revision = selection.shape_revision;
                    pick.can_undo = selection.can_undo;
                    pick.can_redo = selection.can_redo;
                    pick.text_request = text_request;
                    if selection.moved && selection.version == pick.version {
                        cx.notify();
                        return true;
                    }
                    if let Some(request) = pick.text_request {
                        if previous_text != Some(request.id) {
                            pick.text_submitting = false;
                            pick.text_input.update(cx, |input, cx| {
                                input.set_value("", window, cx);
                                input.focus(window, cx);
                            });
                            crate::web_panels::keyboard_to_app(window);
                        }
                    } else {
                        if had_text {
                            pick.text_submitting = false;
                        }
                        // Drawing stays in the page so Undo and the next tool
                        // key reach the picker; a selected element, area or a
                        // text handoff hands the keyboard back to the card.
                        if target.is_some()
                            && !selection.frame
                            && !selection.small
                            && (kind != TargetKind::Drawing || had_text)
                        {
                            pick.comment.update(cx, |s, cx| s.focus(window, cx));
                            crate::web_panels::keyboard_to_app(window);
                        }
                    }
                    pick.target = target;
                    pick.kind = kind;
                    pick.version = selection.version;
                    this.browser_note_error = if selection.frame {
                        Some(tr!("Use Select area to mark something inside a frame."))
                    } else if selection.small {
                        Some(tr!("Drag a larger area to mark it."))
                    } else if selection.lost {
                        Some(tr!("The page moved. Choose the area again."))
                    } else {
                        None
                    };
                    cx.notify();
                    true
                });
                if !matches!(updated, Ok(true)) {
                    return;
                }
            }
            let _ = this.update_in(cx, |this, _, cx| {
                if this
                    .pick_for(&live)
                    .is_some_and(|p| matches!(p.phase, Phase::Selecting))
                {
                    this.cancel_browser_note();
                    cx.notify();
                }
            });
        })
        .detach();
        cx.notify();
    }

    fn pick_for(&mut self, live: &LivePicker) -> Option<&mut Pick> {
        self.browser_pick
            .as_mut()
            .filter(|p| std::ptr::eq(p.live.as_ref(), live))
    }

    pub(crate) fn cancel_browser_note(&mut self) -> bool {
        let pick = self.browser_pick.take();
        let error = self.browser_note_error.take();
        pick.is_some() || error.is_some()
    }

    pub(crate) fn sync_browser_note(&mut self, thread: &str, cx: &mut Context<Self>) {
        if self
            .browser_pick
            .as_ref()
            .is_some_and(|p| !p.valid(thread, cx))
        {
            self.cancel_browser_note();
        }
    }

    #[cfg(feature = "automation")]
    pub(crate) fn browser_note_dump(&self, thread: &str, cx: &App) -> Value {
        let Some(pick) = self
            .browser_pick
            .as_ref()
            .filter(|pick| pick.thread == thread)
        else {
            return Value::Null;
        };
        let (x, y, w, h) = pick.live.page.bounds();
        let editor = pick
            .editor
            .get()
            .filter(|_| pick.anchor.is_some())
            .map(|b| {
                [
                    f32::from(b.origin.x) - x,
                    f32::from(b.origin.y) - y,
                    f32::from(b.size.width),
                    f32::from(b.size.height),
                ]
            });
        json!({
            "editor": editor,
            "targetRect": pick.anchor.map(|a| [a.x * w, a.y * h, a.w * w, a.h * h]),
            "ready": pick.ready,
            "target": pick.target,
            "kind": pick.kind.as_str(),
            "tool": pick.tool,
            "colour": pick.color,
            "width": pick.width,
            "textSize": pick.font_size,
            "drawings": pick.drawings,
            "shapeRevision": pick.shape_revision,
            "canUndo": pick.can_undo,
            "canRedo": pick.can_redo,
            "textPending": pick.text_request.is_some(),
            "textSubmitting": pick.text_submitting,
            "comment": pick.comment.read(cx).value().to_string(),
            "attaching": matches!(pick.phase, Phase::Attaching),
        })
    }

    fn confirm_browser_note(&mut self, send: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Some(thread) = self.thread(cx) else {
            return;
        };
        if self
            .browser_pick
            .as_ref()
            .is_some_and(|pick| pick.text_request.is_some())
        {
            self.browser_note_error = Some(tr!("Add or cancel the page text first."));
            cx.notify();
            return;
        }
        let Some(pick) = self.browser_pick.as_mut().filter(|p| {
            matches!(p.phase, Phase::Selecting)
                && p.valid(&thread.id, cx)
                && !p.comment.read(cx).has_composition()
        }) else {
            return;
        };
        let Some(target) = pick.target.clone() else {
            return;
        };
        let Some(app) = self.app.upgrade() else {
            return;
        };
        let composer = app.update(cx, |app, cx| app.composer_for(&thread.id, window, cx));
        if send && !composer.read(cx).browser_comment_can_send(cx) {
            return;
        }
        let mut note = PageNote {
            id: String::new(),
            offset: None,
            url: clean_url(&pick.address).to_owned(),
            title: pick.title.clone(),
            target,
            comment: pick.comment.read(cx).value().trim().to_owned(),
            image: None,
            markup: None,
        };
        note.identify();
        composer.update(cx, |composer, cx| {
            composer.begin_page_note(note.clone(), cx)
        });
        let send_state = send.then(|| composer.read(cx).browser_comment_send_state(cx));
        app.update(cx, |app, cx| app.persist_page_comment(cx));
        let live = pick.live.clone();
        let version = pick.version;
        let shape_count = pick.drawings;
        let shape_revision = pick.shape_revision;
        let tool = pick.tool.clone();
        let client = self.client.clone();
        let prior_focus = pick.prior_focus.clone();
        let comment_focus = pick.comment.read(cx).focus_handle(cx);
        let origin = thread.id;
        self.browser_note_error = None;
        pick.phase = Phase::Attaching;
        pick.editor.set(None);

        cx.spawn_in(window, async move |pane, cx| {
            // Once accepted, capture and attachment belong to the originating
            // composer even if the page or the pane is closed meanwhile.
            let capture = live
                .capture(version, shape_count, shape_revision, &tool, cx)
                .await;
            live.stop();
            if let Some(capture) = capture {
                let document = note.url.clone();
                note.markup = capture.markup(document);
                let path = cx
                    .background_executor()
                    .spawn(async move {
                        crate::composer::stage_private(
                            &crate::composer::paste_base(),
                            "page-comment.png",
                            &capture.image.bytes,
                        )
                    })
                    .await;
                if let Some(path) = path {
                    let imported = crate::call(client, "media.import", json!({"path": path}))
                        .await
                        .ok();
                    note.image = imported.and_then(|reply| {
                        ImageRef::decode(&reply["image"])
                            .map(|image| crate::composer::image_ref_json(&image))
                    });
                    crate::composer::unstage(&path);
                }
            }
            let mut accepted = Some(note);
            let _ = cx.update(|window, cx| {
                let Some(note) = accepted.take() else { return };
                let no_image = note.image.is_none();
                let visible = pane
                    .update(cx, |pane, cx| {
                        let current = pane.pick_for(&live).is_some();
                        let valid = current
                            && pane.dock_showing(crate::highlights::BROWSER, cx)
                            && pane
                                .browser_pick
                                .as_ref()
                                .is_some_and(|pick| pick.valid(&origin, cx));
                        if current {
                            pane.cancel_browser_note();
                            cx.notify();
                        }
                        valid
                    })
                    .unwrap_or(false);
                let visible = visible && app.read(cx).selected.as_deref() == Some(origin.as_str());
                let send = composer.update(cx, |composer, cx| {
                    composer.finish_page_note_capture(&note.id);
                    let send = send_state.as_ref().is_some_and(|before| {
                        visible
                            && composer.browser_comment_can_send(cx)
                            && before == &composer.browser_comment_send_state(cx)
                    });
                    composer.add_page_note(note, window, cx) && send
                });
                if visible && no_image {
                    window.push_notification(tr!("The comment was added without an image."), cx);
                }
                // Persist the attached payload before trying to send it.
                let saved = app.update(cx, |app, cx| app.persist_page_comment(cx));
                if send && saved {
                    composer.update(cx, |composer, cx| composer.send(window, cx));
                }
                let focus = window.focused(cx);
                if visible && (focus.is_none() || focus.as_ref() == Some(&comment_focus)) {
                    if let Some(focus) = prior_focus {
                        window.focus(&focus, cx);
                    }
                    crate::web_panels::keyboard_to_app(window);
                }
            });
            if let Some(note) = accepted {
                // An accepted comment still belongs to its draft when its
                // floating browser window closes during the image import.
                composer.update(cx, |composer, cx| {
                    composer.finish_page_note_capture(&note.id);
                    composer.queue_page_note(note, cx);
                });
                app.update(cx, |app, cx| app.persist_page_comment(cx));
            }
        })
        .detach();
        cx.notify();
    }

    /// Copy details is the explicit export of the note's current text and
    /// target. The image stays in the draft's normal attachment path; this
    /// copies no page HTML, form values or other draft text.
    fn copy_browser_note(&self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(thread) = self.thread(cx) else {
            return;
        };
        let Some(pick) = self
            .browser_pick
            .as_ref()
            .filter(|pick| pick.valid(&thread.id, cx))
        else {
            return;
        };
        let Some(target) = pick.target.clone() else {
            return;
        };
        if pick.text_request.is_some() {
            return;
        }
        let export = AnnotationExport::for_note(
            clean_url(&pick.address).to_owned(),
            pick.title.clone(),
            target,
            pick.comment.read(cx).value().trim().to_owned(),
            false,
        );
        cx.write_to_clipboard(ClipboardItem::new_string(export.to_text()));
        window.push_notification(tr!("Copied the page comment details."), cx);
    }

    /// Send the typed text to the picker only after the person explicitly
    /// adds it. The text never enters the page's DOM or its keyboard stream.
    fn submit_page_text(&mut self, cx: &mut Context<Self>) {
        let Some(thread) = self.thread(cx) else {
            return;
        };
        let (live, id, x, y, text) = {
            let Some(pick) = self
                .browser_pick
                .as_ref()
                .filter(|pick| pick.valid(&thread.id, cx))
            else {
                return;
            };
            let Some(request) = pick.text_request else {
                return;
            };
            if pick.text_submitting {
                return;
            }
            let text = pick
                .text_input
                .read(cx)
                .value()
                .replace(['\n', '\r'], " ")
                .trim()
                .to_owned();
            if text.is_empty() {
                return;
            }
            (pick.live.clone(), request.id, request.x, request.y, text)
        };
        if let Some(pick) = self.browser_pick.as_mut() {
            pick.text_submitting = true;
        }
        self.browser_note_error = None;
        cx.spawn(async move |this, cx| {
            let placed = live.add_text(id, x, y, &text, cx).await;
            let _ = this.update(cx, |this, cx| {
                let Some(pick) = this.pick_for(&live) else {
                    return;
                };
                if !placed {
                    pick.text_submitting = false;
                    this.browser_note_error = Some(tr!("Couldn't place the page text."));
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn cancel_page_text(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(pick) = self.browser_pick.as_mut() else {
            return;
        };
        let Some(request) = pick.text_request else {
            return;
        };
        pick.text_request = None;
        pick.ignored_text = Some(request.id);
        pick.text_submitting = false;
        pick.text_input.update(cx, |input, cx| {
            input.set_value("", window, cx);
        });
        pick.live.cancel_text(request.id);
        let keep_card =
            pick.target.is_some() && (pick.kind != TargetKind::Drawing || pick.drawings > 0);
        if keep_card {
            pick.comment.update(cx, |input, cx| input.focus(window, cx));
            crate::web_panels::keyboard_to_app(window);
        } else {
            pick.target = None;
            pick.anchor = None;
            if let Some(focus) = pick.prior_focus.clone() {
                window.focus(&focus, cx);
                crate::web_panels::keyboard_to_app(window);
            }
        }
        self.browser_note_error = None;
        cx.notify();
    }

    pub(crate) fn render_browser_note_toolbar(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let pick = self.browser_pick.as_ref()?;
        if !matches!(pick.phase, Phase::Selecting) {
            return None;
        }
        let current = Tool::from_id(&pick.tool).unwrap_or(if pick.element {
            Tool::Select
        } else {
            Tool::Region
        });
        let next_tool = current.next();
        let color_index = COLORS
            .iter()
            .position(|(colour, _)| *colour == pick.color.as_str())
            .unwrap_or(0);
        let next_color = COLORS[(color_index + 1) % COLORS.len()].0;
        let text_tool = matches!(current, Tool::Text);
        let width_index = WIDTHS
            .iter()
            .position(|width| *width == pick.width)
            .unwrap_or(1);
        let next_width = WIDTHS[(width_index + 1) % WIDTHS.len()];
        let font_index = FONT_SIZES
            .iter()
            .position(|size| *size == pick.font_size)
            .unwrap_or(1);
        let next_font = FONT_SIZES[(font_index + 1) % FONT_SIZES.len()];
        let size = if text_tool {
            pick.font_size
        } else {
            pick.width
        };
        let tool = cx.listener(move |this, _: &ClickEvent, _, cx| {
            if let Some(pick) = &mut this.browser_pick {
                if matches!(next_tool, Tool::Select | Tool::Region) {
                    pick.element = matches!(next_tool, Tool::Select);
                }
                pick.live.set_tool(next_tool);
                this.browser_note_error = None;
                cx.notify();
            }
        });
        let colour = cx.listener(move |this, _: &ClickEvent, _, cx| {
            if let Some(pick) = &mut this.browser_pick {
                pick.color = next_color.to_owned();
                pick.live.set_color(next_color);
                this.browser_note_error = None;
                cx.notify();
            }
        });
        let size_click = cx.listener(move |this, _: &ClickEvent, _, cx| {
            if let Some(pick) = &mut this.browser_pick {
                if text_tool {
                    pick.font_size = next_font;
                    pick.live.set_font_size(next_font);
                } else {
                    pick.width = next_width;
                    pick.live.set_width(next_width);
                }
                this.browser_note_error = None;
                cx.notify();
            }
        });
        let undo = cx.listener(|this, _: &ClickEvent, _, cx| {
            if let Some(pick) = &this.browser_pick {
                pick.live.undo();
            }
            this.browser_note_error = None;
            cx.notify();
        });
        let redo = cx.listener(|this, _: &ClickEvent, _, cx| {
            if let Some(pick) = &this.browser_pick {
                pick.live.redo();
            }
            this.browser_note_error = None;
            cx.notify();
        });
        let cancel = cx.listener(|this, _: &ClickEvent, window, cx| {
            if let Some(focus) = this
                .browser_pick
                .as_ref()
                .and_then(|pick| pick.prior_focus.as_ref())
            {
                window.focus(focus, cx);
            }
            crate::web_panels::keyboard_to_app(window);
            this.cancel_browser_note();
            cx.notify();
        });
        Some(
            h_flex()
                .id("browser-note-toolbar")
                .h(px(crate::agent_browser::ADDRESS_ROW_HEIGHT))
                .overflow_x_scroll()
                .gap(px(5.))
                .items_center()
                .px(px(6.))
                .flex_none()
                .child(
                    PushButton::new(
                        "browser-note-tool",
                        current.label(),
                        tr!("Change the page annotation tool"),
                    )
                    .small()
                    .disabled(!pick.ready)
                    .render(cx, tool),
                )
                .child(
                    PushButton::new(
                        "browser-note-colour",
                        color_name(&pick.color),
                        tr!("Change the annotation colour"),
                    )
                    .small()
                    .disabled(!pick.ready)
                    .render(cx, colour),
                )
                .child(
                    PushButton::new(
                        "browser-note-size",
                        format!("{}px", size),
                        if text_tool {
                            tr!("Change the text size")
                        } else {
                            tr!("Change the drawing width")
                        },
                    )
                    .small()
                    .disabled(!pick.ready)
                    .render(cx, size_click),
                )
                .child(
                    PushButton::new(
                        "browser-note-undo",
                        tr!("Undo"),
                        tr!("Undo the last page drawing"),
                    )
                    .small()
                    .disabled(!pick.ready || !pick.can_undo)
                    .render(cx, undo),
                )
                .child(
                    PushButton::new(
                        "browser-note-redo",
                        tr!("Redo"),
                        tr!("Redo the last undone page drawing"),
                    )
                    .small()
                    .disabled(!pick.ready || !pick.can_redo)
                    .render(cx, redo),
                )
                .child(
                    PushButton::new(
                        "browser-note-stop",
                        tr!("Cancel"),
                        tr!("Cancel page comment"),
                    )
                    .small()
                    .render(cx, cancel),
                )
                .into_any_element(),
        )
    }

    pub(crate) fn render_browser_note_overlay(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let pick = self.browser_pick.as_ref()?;
        let anchor = pick.anchor?;
        if !matches!(pick.phase, Phase::Selecting) {
            return None;
        }
        let page = pick.live.page.clone();
        let editor = pick.editor.clone();
        let background = cx.theme().popover;
        let border = palette(cx).card_border;
        let card = self.render_browser_note_controls(cx)?;
        Some(
            canvas(
                move |bounds, window, cx| {
                    let width = placement::compact_width(bounds.size);
                    let mut element = div()
                        .w(width)
                        .bg(background)
                        .border_1()
                        .border_color(border)
                        .occlude()
                        .child(card)
                        .into_any_element();
                    let measured = element.layout_as_root(
                        size(AvailableSpace::Definite(width), AvailableSpace::MinContent),
                        window,
                        cx,
                    );
                    let origin = placement::compact_origin(bounds, anchor, measured);
                    let rect = Bounds::new(origin, measured);
                    element.prepaint_at(origin, window, cx);
                    editor.set(Some(rect));
                    crate::web_panels::place_browser_comment(&page, rect, window);
                    element
                },
                |_, mut element, window, cx| element.paint(window, cx),
            )
            .absolute()
            .inset_0()
            .into_any_element(),
        )
    }

    fn render_browser_note_controls(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let pick = self.browser_pick.as_ref()?;
        let attach = cx.listener(|this, _: &ClickEvent, window, cx| {
            this.confirm_browser_note(false, window, cx)
        });
        let copy =
            cx.listener(|this, _: &ClickEvent, window, cx| this.copy_browser_note(window, cx));
        let add_text = cx.listener(|this, _: &ClickEvent, _, cx| this.submit_page_text(cx));
        let cancel_text =
            cx.listener(|this, _: &ClickEvent, window, cx| this.cancel_page_text(window, cx));
        let text_owner = cx.entity().downgrade();
        Some(
            v_flex()
                .key_context("BrowserNote")
                .p(px(6.))
                .gap(px(4.))
                .flex_none()
                .on_action(cx.listener(|this, enter: &Enter, window, cx| {
                    if enter.shift {
                        cx.propagate();
                    } else {
                        this.confirm_browser_note(enter.secondary, window, cx);
                    }
                }))
                .on_action(cx.listener(|this, _: &Escape, window, cx| {
                    let (text_waiting, text_ignored) = this
                        .browser_pick
                        .as_ref()
                        .map(|pick| (pick.text_request.is_some(), pick.ignored_text.is_some()))
                        .unwrap_or((false, false));
                    if text_waiting {
                        this.cancel_page_text(window, cx);
                        return;
                    }
                    // The text field's capture handler may already have
                    // cancelled, leaving the same Escape to bubble here.
                    if text_ignored {
                        if let Some(pick) = this.browser_pick.as_mut() {
                            pick.ignored_text = None;
                        }
                        cx.notify();
                        return;
                    }
                    let Some(pick) = this.browser_pick.as_ref().filter(|pick| {
                        matches!(pick.phase, Phase::Selecting)
                            && !pick.comment.read(cx).has_composition()
                    }) else {
                        return;
                    };
                    if let Some(focus) = pick.prior_focus.clone() {
                        window.focus(&focus, cx);
                    }
                    crate::web_panels::keyboard_to_app(window);
                    this.cancel_browser_note();
                    cx.notify();
                }))
                .when_some(self.browser_note_error, |card, error| {
                    card.child(
                        div()
                            .text_color(palette(cx).failed)
                            .truncate()
                            .child(error.to_owned()),
                    )
                })
                .when(pick.text_request.is_some(), |card| {
                    card.child(
                        v_flex()
                            .gap(px(3.))
                            .on_action(cx.listener(|this, _: &Escape, window, cx| {
                                this.cancel_page_text(window, cx);
                                cx.stop_propagation();
                            }))
                            .child(
                                div()
                                    .text_size(px(10.))
                                    .text_color(palette(cx).secondary)
                                    .child(tr!("Text on the page")),
                            )
                            .child(
                                h_flex()
                                    .items_start()
                                    .gap(px(6.))
                                    .child(
                                        div()
                                            .flex_1()
                                            .min_w_0()
                                            .capture_key_down(move |event, window, cx| {
                                                if event.keystroke.key == "escape" {
                                                    let _ = text_owner.update(cx, |this, cx| {
                                                        this.cancel_page_text(window, cx)
                                                    });
                                                    cx.stop_propagation();
                                                }
                                            })
                                            .child(Textarea::new(&pick.text_input).small()),
                                    )
                                    .child(
                                        PushButton::new(
                                            "browser-note-text-add",
                                            tr!("Add text"),
                                            tr!("Place the typed text on the page"),
                                        )
                                        .small()
                                        .disabled(pick.text_submitting)
                                        .render(cx, add_text),
                                    )
                                    .child(
                                        PushButton::new(
                                            "browser-note-text-cancel",
                                            tr!("Cancel text"),
                                            tr!("Discard the typed text"),
                                        )
                                        .small()
                                        .render(cx, cancel_text),
                                    ),
                            )
                            .child(
                                div()
                                    .text_size(px(10.))
                                    .text_color(palette(cx).secondary)
                                    .child(tr!("The page only gets this text when you add it.")),
                            ),
                    )
                })
                .child(
                    h_flex()
                        .items_start()
                        .gap(px(6.))
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .child(Textarea::new(&pick.comment).small()),
                        )
                        .child(
                            PushButton::new(
                                "browser-note-attach",
                                tr!("Attach"),
                                tr!("Attach to this thread's draft"),
                            )
                            .small()
                            .disabled(pick.target.is_none() || pick.text_request.is_some())
                            .render(cx, attach),
                        ),
                )
                .child(
                    h_flex()
                        .items_center()
                        .gap(px(4.))
                        .flex_wrap()
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .truncate()
                                .text_size(px(10.))
                                .text_color(palette(cx).secondary)
                                .child(pick.target.clone().unwrap_or_default()),
                        )
                        .child(
                            PushButton::new(
                                "browser-note-copy",
                                tr!("Copy details"),
                                tr!("Copy this page comment's text and target"),
                            )
                            .small()
                            .disabled(pick.target.is_none() || pick.text_request.is_some())
                            .render(cx, copy),
                        ),
                )
                .into_any_element(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::PageNote;
    use serde_json::{json, Value};

    fn parse_note(value: Value) -> PageNote {
        serde_json::from_value(value).unwrap()
    }

    #[test]
    fn an_older_page_comment_reads_without_a_drawing() {
        let note = parse_note(json!({
            "title": "旧", "url": "https://example.test/a", "target": "Selected region",
            "comment": "移行", "image": null
        }));
        assert_eq!(note.drawing_count(), 0);
        assert!(note.markup.is_none());
        let saved = serde_json::to_value(&note).unwrap();
        assert!(saved.get("markup").is_none());
    }

    #[test]
    fn a_saved_drawing_survives_the_draft_and_stays_on_its_document() {
        let note = parse_note(json!({
            "title": "Example", "url": "https://example.test/a",
            "target": "Drawing", "comment": "ここ", "image": null,
            "markup": { "version": 1, "document": "https://example.test/a", "revision": 3,
                        "shapes": [{ "kind": "arrow", "color": "#ef4444", "width": 4.0,
                                     "from": { "x": 1.0, "y": 2.0 }, "to": { "x": 30.0, "y": 40.0 } }] }
        }));
        assert_eq!(note.drawing_count(), 1);
        let round_trip = parse_note(serde_json::to_value(&note).unwrap());
        assert_eq!(round_trip.drawing_count(), 1);
        let mut other = round_trip;
        other.url = "https://example.test/other".to_owned();
        assert_eq!(other.drawing_count(), 0);
    }

    #[test]
    fn a_drawing_from_another_document_is_dropped_while_the_note_stays() {
        let note = parse_note(json!({
            "title": "Example", "url": "https://example.test/a",
            "target": "Drawing", "comment": "ここ", "image": null,
            "markup": { "version": 1, "document": "https://example.test/b", "revision": 3,
                        "shapes": [{ "kind": "pen", "color": "#ef4444", "width": 4.0,
                                     "points": [{ "x": 1.0, "y": 2.0 }] }] }
        }));
        assert!(note.markup.is_none());
        assert_eq!(note.comment, "ここ");
        assert_eq!(note.drawing_count(), 0);
    }

    #[test]
    fn removing_the_picture_keeps_the_saved_drawing() {
        let mut note = parse_note(json!({
            "title": "Example", "url": "https://example.test/a",
            "target": "Drawing", "comment": "ここ",
            "image": { "path": "/tmp/page.png", "mediaType": "image/png" },
            "markup": { "version": 1, "document": "https://example.test/a", "revision": 3,
                        "shapes": [{ "kind": "text", "color": "#111827", "at": { "x": 1.0, "y": 2.0 },
                                     "text": "こんにちは", "fontSize": 18.0 }] }
        }));
        assert_eq!(note.drawing_count(), 1);
        note.image = None;
        assert_eq!(note.drawing_count(), 1);
        let round_trip = parse_note(serde_json::to_value(&note).unwrap());
        assert_eq!(round_trip.drawing_count(), 1);
        assert!(round_trip.image().is_none());
    }

    #[test]
    fn an_invalid_saved_drawing_leaves_the_note_and_its_image() {
        let note = parse_note(json!({
            "title": "Example", "url": "https://example.test/a",
            "target": "Drawing", "comment": "ここ",
            "image": { "path": "/tmp/page.png", "mediaType": "image/png" },
            "markup": { "version": 1, "document": "https://example.test/a", "revision": 3,
                        "shapes": [{ "kind": "future", "color": "#ef4444" }] }
        }));
        assert!(note.markup.is_none());
        assert!(note.image().is_some());
        assert_eq!(note.drawing_count(), 0);
    }
}

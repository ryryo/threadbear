use super::*;
use gpui_kit::component::WindowExt as _;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};
use threadbear_client::runner::Client;

const NOTICE_DURATION: Duration = Duration::from_millis(3_200);

async fn call_memory_panel(
    client: Arc<Client>,
    session: u64,
    method: &'static str,
    params: Value,
) -> Option<Value> {
    // The client's timeouts and transport use Tokio, while the caller runs on GPUI.
    crate::RT
        .spawn(async move { client.call_for_session(session, method, params).await })
        .await
        .ok()?
        .ok()
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum Origin {
    Bot {
        thread: String,
        bot: String,
        conversation: String,
    },
    Group {
        group: String,
        revision: u64,
    },
}

#[derive(Clone, Deserialize, PartialEq, Eq, Hash)]
#[serde(tag = "kind", content = "id", rename_all = "camelCase")]
pub(super) enum Target {
    Bot(String),
    Group(String),
}

#[derive(Deserialize)]
struct Notice {
    target: Target,
    at: i64,
}

struct Update {
    at: i64,
    received: Instant,
}

#[derive(Deserialize)]
struct Lease {
    id: String,
    url: String,
}

impl Lease {
    fn address(&self, path: &str, language: &str, theme: &str) -> Option<String> {
        let (base, fragment) = self.url.split_once('#')?;
        let port: u16 = base
            .strip_prefix("http://127.0.0.1:")?
            .strip_suffix(path)?
            .parse()
            .ok()?;
        if port == 0
            || fragment != self.id
            || fragment.len() != 64
            || !fragment
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        {
            return None;
        }
        Some(format!(
            "http://127.0.0.1:{port}{path}?lang={language}&theme={theme}#{fragment}"
        ))
    }
}

struct Page {
    lease: String,
    address: String,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum PanelKind {
    Memory,
    Tasks,
    Schedules,
}

struct View {
    request: u64,
    session: u64,
    origin: Origin,
    kind: PanelKind,
    page: Option<Page>,
    error: bool,
    focused: bool,
    back: FocusHandle,
    open_focus: Option<FocusHandle>,
}

fn memory_focus_available<T: PartialEq>(
    current: Option<&T>,
    composer: Option<&T>,
    back: &T,
    shell: &T,
) -> bool {
    // The shell holds logical focus when no mounted native control does.
    current.is_none() || current == composer || current == Some(back) || current == Some(shell)
}

impl View {
    fn key(&self) -> String {
        format!("owner-memory:{}", self.request)
    }

    fn matches(&self, request: u64, session: u64, origin: &Origin) -> bool {
        self.request == request && self.session == session && &self.origin == origin
    }
}

#[derive(Default)]
pub(super) struct ConversationMemory {
    pub(super) available: bool,
    pub(super) group_available: bool,
    pub(super) tasks_available: bool,
    pub(super) schedules_available: bool,
    next_request: u64,
    view: Option<View>,
    news: HashMap<Target, Update>,
}

impl Threadbear {
    fn conversation_memory_origin(&self) -> Option<Origin> {
        if !self.bots.conversation_memory.available
            || self.open_project().is_some()
            || self.subagent_pane.is_some()
        {
            return None;
        }
        if self.home_page() == Some(SidebarMode::Bots) {
            if !self.bots.conversation_memory.group_available {
                return None;
            }
            let (group, revision) = self.active_group_memory_origin()?;
            return Some(Origin::Group { group, revision });
        }
        if self.home_page().is_some() || self.pane.is_none() {
            return None;
        }
        let thread = self.open_thread()?;
        let link = thread.bot_link.as_ref()?;
        if thread.is_remote()
            || thread.is_archived()
            || thread.moving.is_some()
            || link.group_id.is_some()
            || link.task_id.is_some()
            || self
                .bots
                .list
                .iter()
                .any(|bot| bot.id == link.bot_id && bot.archived_at.is_some())
        {
            return None;
        }
        Some(Origin::Bot {
            thread: thread.id.clone(),
            bot: link.bot_id.clone(),
            conversation: link.conversation_id.clone(),
        })
    }

    pub(super) fn can_open_conversation_memory(&self, cx: &App) -> bool {
        cfg!(target_os = "macos")
            && self.bots.conversation_memory.available
            && crate::web_runtime::runtime(cx).is_some_and(|runtime| {
                runtime.read(cx).state == threadbear_core::web_runtime::State::Ready
            })
    }

    pub(crate) fn can_open_current_bot_memory(&self, id: &str, cx: &App) -> bool {
        self.can_open_conversation_memory(cx)
            && matches!(self.conversation_memory_origin(), Some(Origin::Bot { thread, .. }) if thread == id)
    }

    pub(crate) fn open_current_bot_memory(
        &mut self,
        id: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if let Some(Origin::Bot { thread, bot, .. }) = self.conversation_memory_origin() {
            if thread == id {
                self.open_conversation_memory(Target::Bot(bot), window, cx);
            }
        }
    }

    pub(super) fn recent_memory_update(
        &self,
        group: Option<&str>,
        bots: &[String],
    ) -> Option<Target> {
        let now = Instant::now();
        let group = group.map(|id| Target::Group(id.to_owned()));
        let candidates = group
            .into_iter()
            .chain(bots.iter().cloned().map(Target::Bot));
        candidates
            .filter_map(|target| {
                let update = self.bots.conversation_memory.news.get(&target)?;
                (now.duration_since(update.received) < NOTICE_DURATION)
                    .then_some((target, update.at))
            })
            // If the Runner clock ties, keep the first target like the original header.
            .reduce(|old, new| if new.1 > old.1 { new } else { old })
            .map(|(target, _)| target)
    }

    pub(crate) fn note_conversation_memory_update(
        &mut self,
        params: &Value,
        cx: &mut Context<Self>,
    ) {
        let Ok(notice) = serde_json::from_value::<Notice>(params.clone()) else {
            return;
        };
        let now = Instant::now();
        let news = &mut self.bots.conversation_memory.news;
        news.retain(|_, update| now.duration_since(update.received) < NOTICE_DURATION);
        if news
            .get(&notice.target)
            .is_some_and(|old| old.at >= notice.at)
        {
            return;
        }
        news.insert(
            notice.target,
            Update {
                at: notice.at,
                received: now,
            },
        );
        cx.notify();
        cx.spawn(async move |this, cx| {
            cx.background_executor().timer(NOTICE_DURATION).await;
            let _ = this.update(cx, |_, cx| cx.notify());
        })
        .detach();
    }

    pub(super) fn open_conversation_memory(
        &mut self,
        target: Target,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.open_conversation_panel(target, PanelKind::Memory, window, cx);
    }

    pub(super) fn can_open_conversation_tasks(&self, cx: &App) -> bool {
        self.bots.conversation_memory.tasks_available && self.can_open_conversation_memory(cx)
    }

    pub(super) fn open_conversation_tasks(
        &mut self,
        target: Target,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.can_open_conversation_tasks(cx) {
            self.open_conversation_panel(target, PanelKind::Tasks, window, cx);
        }
    }

    pub(super) fn can_open_conversation_schedules(&self, cx: &App) -> bool {
        self.bots.conversation_memory.schedules_available && self.can_open_conversation_memory(cx)
    }

    pub(super) fn open_conversation_schedules(
        &mut self,
        target: Target,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.can_open_conversation_schedules(cx) {
            self.open_conversation_panel(target, PanelKind::Schedules, window, cx);
        }
    }

    pub(crate) fn open_linked_bot_schedules(
        &mut self,
        id: &str,
        schedule: Option<&str>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some((bot, edit)) = self.threads.get(id).and_then(|thread| {
            let bot = workspace::personal_bot(thread)?.to_owned();
            let link = thread.bot_link.as_ref()?;
            let edit = schedule.map(|schedule| {
                json!({
                    "scheduleId": schedule,
                    "botId": link.bot_id.as_str(),
                    "conversationId": link.conversation_id.as_str(),
                    "threadId": id,
                })
            });
            Some((bot, edit))
        }) else {
            return;
        };
        if let Some(edit) = edit {
            if !self.bots.schedules_available
                || self.bots.busy
                || self.bots.editor.is_some()
                || self.group_edit_in_progress()
            {
                return;
            }
            let original = self.uses_original_workspace_schedule_edit(cx);
            self.remember_workspace_conversation();
            self.set_mode(SidebarMode::Bots, cx);
            self.open_bot_schedules_with_edit(Some(edit), cx);
            if !original {
                self.bots.error = Some(tr!("That Bot schedule cannot be opened directly here. Find it in Bot schedules.").into());
                cx.notify();
            }
            return;
        }
        let target_is_open = matches!(
            self.conversation_memory_origin(),
            Some(Origin::Bot { thread, .. }) if thread == id
        );
        if target_is_open && self.can_open_conversation_schedules(cx) {
            self.open_conversation_schedules(Target::Bot(bot), window, cx);
            return;
        }
        if !self.bots.schedules_available
            || self.bots.busy
            || self.bots.editor.is_some()
            || self.group_edit_in_progress()
        {
            return;
        }
        self.remember_workspace_conversation();
        self.set_mode(SidebarMode::Bots, cx);
        self.open_bot_schedules(cx);
    }

    fn open_conversation_panel(
        &mut self,
        target: Target,
        kind: PanelKind,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if window.window_handle() != self.main_window
            || !self.can_open_conversation_memory(cx)
            || self.bots.conversation_memory.view.is_some()
        {
            return;
        }
        let (Some(origin), Some(session)) = (
            self.conversation_memory_origin(),
            self.client.connected_session(),
        ) else {
            return;
        };
        let (params, path) = match (&origin, target) {
            (
                Origin::Bot {
                    thread,
                    bot,
                    conversation,
                },
                Target::Bot(id),
            ) if *bot == id && kind == PanelKind::Schedules => (
                json!({ "conversationSchedules": { "kind": "conversation", "botId": bot, "conversationId": conversation, "threadId": thread } }),
                "/conversation-schedules",
            ),
            (Origin::Group { group, .. }, Target::Group(id))
                if *group == id && kind == PanelKind::Schedules =>
            {
                (
                    json!({ "conversationSchedules": { "kind": "group", "groupId": group } }),
                    "/conversation-schedules",
                )
            }
            (
                Origin::Bot {
                    thread,
                    bot,
                    conversation,
                },
                Target::Bot(id),
            ) if *bot == id && kind == PanelKind::Tasks => (
                json!({ "conversationTasks": { "botId": bot, "conversationId": conversation, "threadId": thread } }),
                "/conversation-tasks",
            ),
            (Origin::Group { group, .. }, Target::Group(id))
                if *group == id && kind == PanelKind::Tasks =>
            {
                (
                    json!({ "conversationTasks": { "groupId": group } }),
                    "/conversation-tasks",
                )
            }
            (
                Origin::Bot {
                    thread,
                    bot,
                    conversation,
                },
                Target::Bot(id),
            ) if *bot == id && kind == PanelKind::Memory => (
                json!({ "botMemory": { "botId": bot, "conversationId": conversation, "threadId": thread } }),
                "/bot-memory",
            ),
            (Origin::Group { group, .. }, Target::Group(id))
                if *group == id && kind == PanelKind::Memory =>
            {
                (
                    json!({ "groupMemory": { "groupId": group } }),
                    "/group-memory",
                )
            }
            (Origin::Group { group, .. }, Target::Bot(id)) if kind == PanelKind::Memory => (
                json!({ "groupMemory": { "groupId": group, "memberBotId": id } }),
                "/group-memory",
            ),
            _ => return,
        };
        let state = &mut self.bots.conversation_memory;
        state.next_request = state.next_request.wrapping_add(1);
        let request = state.next_request;
        state.view = Some(View {
            request,
            session,
            origin: origin.clone(),
            kind,
            page: None,
            error: false,
            focused: false,
            back: cx.focus_handle(),
            open_focus: window.focused(cx),
        });
        cx.notify();
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            let result =
                call_memory_panel(client.clone(), session, "bots.profilePanel.open", params)
                    .await
                    .and_then(|value| serde_json::from_value::<Lease>(value).ok());
            let unused = this
                .update(cx, |app, cx| {
                    let current = app.conversation_memory_origin() == Some(origin.clone())
                        && app.client.connected_session() == Some(session);
                    let view = app
                        .bots
                        .conversation_memory
                        .view
                        .as_mut()
                        .filter(|view| current && view.matches(request, session, &origin));
                    let Some(view) = view else {
                        return result.as_ref().map(|lease| lease.id.clone());
                    };
                    if let Some(lease) = &result {
                        let theme = if cx.theme().mode.is_dark() {
                            "dark"
                        } else {
                            "light"
                        };
                        let language = threadbear_core::i18n::active_locale().name();
                        if let Some(address) = lease.address(path, language, theme) {
                            view.page = Some(Page {
                                lease: lease.id.clone(),
                                address,
                            });
                            cx.notify();
                            return None;
                        }
                    }
                    view.error = true;
                    cx.notify();
                    result.as_ref().map(|lease| lease.id.clone())
                })
                .unwrap_or_else(|_| result.as_ref().map(|lease| lease.id.clone()));
            if let Some(id) = unused {
                let _ = call_memory_panel(
                    client,
                    session,
                    "bots.profilePanel.close",
                    json!({ "id": id }),
                )
                .await;
            }
        })
        .detach();
    }

    pub(crate) fn dismiss_conversation_memory(&mut self, cx: &mut Context<Self>) {
        let Some(view) = self.bots.conversation_memory.view.take() else {
            return;
        };
        if let Some(page) = view.page.as_ref() {
            crate::web_panels::forget_owner_memory(&view.key(), cx);
            let id = page.lease.clone();
            let client = self.client.clone();
            cx.spawn(async move |_, _| {
                let _ = call_memory_panel(
                    client,
                    view.session,
                    "bots.profilePanel.close",
                    json!({ "id": id }),
                )
                .await;
            })
            .detach();
        }
        cx.notify();
    }

    pub(crate) fn disconnect_conversation_memory(&mut self, cx: &mut Context<Self>) {
        self.bots.conversation_memory.available = false;
        self.bots.conversation_memory.group_available = false;
        self.bots.conversation_memory.news.clear();
        self.dismiss_conversation_memory(cx);
    }

    pub(crate) fn conversation_memory_before_search(
        &self,
        window: &Window,
        cx: &App,
    ) -> Option<(u64, bool)> {
        let view = self.bots.conversation_memory.view.as_ref()?;
        (window.window_handle() == self.main_window).then(|| {
            (
                view.request,
                crate::web_panels::owner_memory_has_keyboard(&view.key(), cx),
            )
        })
    }

    pub(crate) fn can_return_from_memory_search(
        &self,
        request: u64,
        window: &mut Window,
        cx: &mut App,
    ) -> bool {
        self.can_move_memory_keyboard(window, cx)
            && self
                .bots
                .conversation_memory
                .view
                .as_ref()
                .is_some_and(|view| {
                    view.request == request
                        && self.conversation_memory_origin().as_ref() == Some(&view.origin)
                        && self.client.connected_session() == Some(view.session)
                })
    }

    pub(crate) fn restore_conversation_memory_keyboard(
        &mut self,
        request: u64,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.can_return_from_memory_search(request, window, cx) {
            return;
        }
        if let Some(view) = self.bots.conversation_memory.view.as_mut() {
            // Open Anything hid the CEF page. Let the ordinary render path
            // focus it only after it is visible and the native focus is still here.
            view.open_focus = window.focused(cx);
            view.focused = false;
        }
    }

    fn conversation_composer_focus(&self, origin: &Origin, cx: &App) -> Option<FocusHandle> {
        match origin {
            Origin::Bot { .. } => self.pane.as_ref().map(|pane| {
                pane.read(cx)
                    .composer
                    .read(cx)
                    .input
                    .read(cx)
                    .focus_handle(cx)
            }),
            Origin::Group { .. } => self.group_memory_composer_focus(cx),
        }
    }

    fn can_move_memory_keyboard(&self, window: &mut Window, cx: &mut App) -> bool {
        // Headless native automation drives the hidden window’s first
        // responder without making that window key on the user’s desktop.
        window.window_handle() == self.main_window
            && (window.is_window_active() || crate::scripted::unseen())
            && self.anything.is_none()
            && !window.has_active_dialog(cx)
            && !window.has_active_sheet(cx)
    }

    fn close_conversation_memory(
        &mut self,
        explicit: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let focus = window.focused(cx);
        let resume = self
            .bots
            .conversation_memory
            .view
            .as_ref()
            .and_then(|view| {
                let owns_keyboard = crate::web_panels::owner_memory_has_keyboard(&view.key(), cx);
                let composer = self.conversation_composer_focus(&view.origin, cx)?;
                (self.can_move_memory_keyboard(window, cx)
                    && self.conversation_memory_origin().as_ref() == Some(&view.origin)
                    && self.client.connected_session() == Some(view.session)
                    && (owns_keyboard
                        || (explicit
                            && memory_focus_available(
                                focus.as_ref(),
                                Some(&composer),
                                &view.back,
                                &self.root_focus,
                            ))))
                .then(|| (view.request, view.session, view.origin.clone(), composer))
            });
        self.dismiss_conversation_memory(cx);
        let Some((request, session, origin, composer)) = resume else {
            return;
        };
        let entity = cx.entity();
        let window = self.main_window;
        cx.defer(move |cx| {
            let _ = window.update(cx, |_, window, cx| {
                entity.update(cx, |app, cx| {
                    if !app.can_move_memory_keyboard(window, cx)
                        || window.focused(cx) != focus
                        || app.conversation_composer_focus(&origin, cx).as_ref() != Some(&composer)
                        || app.bots.conversation_memory.next_request != request
                        || app.bots.conversation_memory.view.is_some()
                        || app.client.connected_session() != Some(session)
                        || app.conversation_memory_origin().as_ref() != Some(&origin)
                    {
                        return;
                    }
                    match origin {
                        Origin::Bot { .. } => {
                            if let Some(pane) = &app.pane {
                                pane.update(cx, |pane, cx| pane.focus_composer(window, cx));
                            }
                        }
                        Origin::Group { .. } => app.focus_group_memory_composer(window, cx),
                    }
                });
            });
        });
    }

    pub(crate) fn conversation_memory_closed(&mut self, params: &Value, cx: &mut Context<Self>) {
        let Some(id) = params["id"].as_str().map(str::to_owned) else {
            return;
        };
        let entity = cx.entity();
        let main_window = self.main_window;
        cx.defer(move |cx| {
            let _ = main_window.update(cx, |_, window, cx| {
                entity.update(cx, |app, cx| {
                    if app.close_original_owner_panel(&id, cx) {
                        crate::web_panels::keyboard_to_app(window);
                        return;
                    }
                    if app
                        .bots
                        .conversation_memory
                        .view
                        .as_ref()
                        .is_some_and(|view| {
                            app.client.connected_session() == Some(view.session)
                                && view.page.as_ref().is_some_and(|page| page.lease == id)
                        })
                    {
                        app.close_conversation_memory(false, window, cx);
                    }
                });
            });
        });
    }

    pub(crate) fn close_conversation_memory_on_escape(
        &mut self,
        ev: &KeyDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let Some(view) = self.bots.conversation_memory.view.as_ref() else {
            return false;
        };
        if ev.keystroke.key != "escape"
            || !self.can_move_memory_keyboard(window, cx)
            || !crate::text_services::app_has_keyboard(window)
            || !memory_focus_available(
                window.focused(cx).as_ref(),
                self.conversation_composer_focus(&view.origin, cx).as_ref(),
                &view.back,
                &self.root_focus,
            )
        {
            return false;
        }
        self.close_conversation_memory(true, window, cx);
        cx.stop_propagation();
        true
    }

    pub(crate) fn render_conversation_panel(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<(bool, AnyElement)> {
        let view = self.bots.conversation_memory.view.as_ref()?;
        if window.window_handle() != self.main_window {
            return None;
        }
        if self.conversation_memory_origin().as_ref() != Some(&view.origin)
            || self.client.connected_session() != Some(view.session)
        {
            self.dismiss_conversation_memory(cx);
            return None;
        }
        let slot = view.page.as_ref().map(|page| {
            let key = view.key();
            if !view.focused && view.kind == PanelKind::Memory {
                let entity = cx.entity();
                let focus_key = key.clone();
                let request = view.request;
                let window = self.main_window;
                // A covered automation window still lays out its native page
                // when drawn, but may not receive another system display frame.
                cx.defer(move |cx| {
                    let _ = window.update(cx, |_, window, cx| {
                        entity.update(cx, |app, cx| {
                            if !app.can_move_memory_keyboard(window, cx) {
                                return;
                            }
                            let Some(view) = app
                                .bots
                                .conversation_memory
                                .view
                                .as_ref()
                                .filter(|view| view.request == request)
                            else {
                                return;
                            };
                            let focus = window.focused(cx);
                            let composer = app.conversation_composer_focus(&view.origin, cx);
                            if focus == view.open_focus
                                || memory_focus_available(
                                    focus.as_ref(),
                                    composer.as_ref(),
                                    &view.back,
                                    &app.root_focus,
                                )
                            {
                                let focused =
                                    crate::web_panels::focus_owner_memory(&focus_key, window, cx);
                                if let Some(view) = app.bots.conversation_memory.view.as_mut() {
                                    view.focused = focused;
                                }
                            }
                        });
                    });
                });
            }
            crate::web_panels::owner_memory(&key, &page.address, window, cx)
        });
        let (view_id, close_id, close, loading, error) = match view.kind {
            PanelKind::Tasks => (
                "bot-conversation-tasks",
                "bot-task-close",
                tr!("Close tasks"),
                tr!("Opening tasks…"),
                tr!("Could not open this conversation’s tasks."),
            ),
            PanelKind::Schedules => (
                "bot-conversation-schedules",
                "bot-schedule-close",
                tr!("Close schedules"),
                tr!("Opening scheduled tasks…"),
                tr!("Could not open scheduled tasks."),
            ),
            PanelKind::Memory => (
                "bot-conversation-memory",
                "bot-memory-return",
                tr!("Back to conversation"),
                tr!("Opening memory…"),
                tr!("Could not open this conversation’s memory."),
            ),
        };
        Some((
            view.kind != PanelKind::Memory,
            v_flex()
                .id(view_id)
                .size_full()
                .bg(cx.theme().background)
                .child(
                    h_flex().p(px(8.)).child(
                        bot_button(close_id, close, false)
                            .track_focus(&view.back)
                            .on_click(cx.listener(|app, _, window, cx| {
                                app.close_conversation_memory(true, window, cx)
                            })),
                    ),
                )
                .child(
                    div()
                        .flex_1()
                        .min_h_0()
                        .size_full()
                        .child(slot.unwrap_or_else(|| {
                            div()
                                .p(px(12.))
                                .child(if view.error { error } else { loading })
                                .into_any_element()
                        })),
                )
                .into_any_element(),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::{memory_focus_available, Lease};

    #[test]
    fn conversation_pages_only_accept_their_local_path_and_matching_lease() {
        let id = "ab".repeat(32);
        let lease = |url| Lease {
            id: id.clone(),
            url,
        };
        assert!(lease(format!("https://example.org/bot-memory#{id}"))
            .address("/bot-memory", "ja", "dark")
            .is_none());
        assert!(lease(format!("http://127.0.0.1:31111/group-memory#{id}"))
            .address("/bot-memory", "ja", "dark")
            .is_none());
        assert!(lease(format!(
            "http://127.0.0.1:31111/bot-memory#{}",
            "cd".repeat(32)
        ))
        .address("/bot-memory", "ja", "dark")
        .is_none());
        assert_eq!(
            lease(format!("http://127.0.0.1:31111/bot-memory#{id}")).address(
                "/bot-memory",
                "ja",
                "dark"
            ),
            Some(format!(
                "http://127.0.0.1:31111/bot-memory?lang=ja&theme=dark#{id}"
            ))
        );
    }

    #[cfg(feature = "automation")]
    #[gpui_kit::test]
    fn returning_to_the_same_group_does_not_accept_a_previous_request(
        cx: &mut gpui_kit::TestAppContext,
    ) {
        use super::{Origin, PanelKind, View};

        cx.update(|cx| {
            let origin = Origin::Group {
                group: "Group".into(),
                revision: 1,
            };
            let view = View {
                request: 3,
                session: 1,
                origin: origin.clone(),
                kind: PanelKind::Memory,
                page: None,
                error: false,
                focused: false,
                back: cx.focus_handle(),
                open_focus: None,
            };
            assert!(view.matches(3, 1, &origin));
            assert!(!view.matches(2, 1, &origin));
            assert!(!view.matches(3, 2, &origin));
        });
    }

    #[test]
    fn memory_does_not_consume_keys_from_another_native_input() {
        let composer = 1;
        let back = 2;
        let search = 3;
        let shell = 4;
        assert!(memory_focus_available(None, Some(&composer), &back, &shell));
        assert!(memory_focus_available(
            Some(&composer),
            Some(&composer),
            &back,
            &shell
        ));
        assert!(memory_focus_available(
            Some(&back),
            Some(&composer),
            &back,
            &shell
        ));
        assert!(memory_focus_available(
            Some(&shell),
            Some(&composer),
            &back,
            &shell
        ));
        assert!(!memory_focus_available(
            Some(&search),
            Some(&composer),
            &back,
            &shell
        ));
        assert!(!memory_focus_available(Some(&search), None, &back, &shell));
    }
}

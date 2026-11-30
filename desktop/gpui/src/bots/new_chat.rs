//! Recipient and message entry for the Bots sidebar's add button.
use super::*;
use crate::shell::NavPlace;
use gpui_kit::component::input::{Input, InputEvent, InputState};

#[derive(Default)]
pub(super) struct NewChat {
    generation: u64,
    draft: Option<Draft>,
}

struct Draft {
    origin: NavPlace,
    session: u64,
    group_origin: Option<(String, u64)>,
    previous_focus: Option<FocusHandle>,
    visible: bool,
    creating_bot: bool,
    query: Entity<InputState>,
    message: Entity<TextareaState>,
    stage: Stage,
    cursor: usize,
    waiting: bool,
    error: Option<String>,
    focus_on_render: bool,
}

enum Stage {
    Recipients,
    Conversations(Vec<Destination>),
    Members(Vec<String>),
    Group(GroupWrite),
}

#[derive(Clone)]
struct Destination {
    bot: String,
    conversation: String,
    thread: String,
    title: String,
}

#[derive(Clone)]
struct GroupWrite {
    create: Value,
    post_operation: String,
    message: String,
    group: Option<String>,
}

#[derive(Clone)]
enum Choice {
    NewBot,
    NewGroup,
    Bot(String),
    Conversation(Destination),
}

struct Row {
    name: String,
    hint: String,
    mark: Option<String>,
    choice: Choice,
}

async fn request(
    client: std::sync::Arc<threadbear_client::runner::Client>,
    session: u64,
    method: &'static str,
    params: Value,
) -> Result<Value, String> {
    crate::RT
        .spawn(async move { client.call_for_session(session, method, params).await })
        .await
        .map_err(|_| tr!("The Runner stopped responding.").to_string())?
        .map_err(|error| error.message)
}

impl Threadbear {
    pub(super) fn open_bots_new_chat(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(session) = self.client.connected_session() else {
            return;
        };
        if self
            .bots
            .new_chat
            .draft
            .as_ref()
            .is_some_and(|draft| draft.waiting || draft.creating_bot)
        {
            return;
        }
        self.dismiss_conversation_memory(cx);
        self.dismiss_bot_profile(false, cx);
        let origin = self.place();
        let group_origin = self.active_group_memory_origin();
        self.bots.new_chat.generation += 1;
        if let Some(draft) = &mut self.bots.new_chat.draft {
            draft.visible = true;
            draft.origin = origin;
            draft.group_origin = group_origin;
            draft.session = session;
            draft.previous_focus = window.focused(cx);
        } else {
            let query =
                cx.new(|cx| InputState::new(window, cx).placeholder(tr!("Start a chat with…")));
            let message = cx.new(|cx| {
                TextareaState::new(window, cx)
                    .auto_grow(1, 7)
                    .submit_on_enter(true)
                    .placeholder(tr!("Message Bot"))
            });
            crate::unsent::watch(&message, "a new Bot message", cx);
            cx.subscribe_in(&query, window, |this, _, event: &InputEvent, window, cx| {
                if !this.new_chat_current() {
                    return;
                }
                match event {
                    InputEvent::Change => {
                        if let Some(draft) = &mut this.bots.new_chat.draft {
                            draft.cursor = 0;
                        }
                        cx.notify();
                    }
                    InputEvent::PressEnter { shift: false, .. } => {
                        this.choose_highlighted_recipient(window, cx)
                    }
                    _ => {}
                }
            })
            .detach();
            cx.subscribe_in(
                &message,
                window,
                |this, _, event: &InputEvent, window, cx| {
                    if matches!(event, InputEvent::PressEnter { shift: false, .. })
                        && this.new_chat_current()
                    {
                        this.commit_new_chat_group(window, cx);
                    }
                    cx.notify();
                },
            )
            .detach();
            self.bots.new_chat.draft = Some(Draft {
                origin,
                session,
                group_origin,
                previous_focus: window.focused(cx),
                visible: true,
                creating_bot: false,
                query,
                message,
                stage: Stage::Recipients,
                cursor: 0,
                waiting: false,
                error: None,
                focus_on_render: false,
            });
        }
        self.focus_new_chat_query(window, cx);
        cx.notify();
    }

    pub(super) fn new_chat_current(&self) -> bool {
        self.bots.new_chat.draft.as_ref().is_some_and(|draft| {
            draft.visible
                && self.place() == draft.origin
                && self.client.connected_session() == Some(draft.session)
                && (draft.creating_bot || self.active_group_memory_origin() == draft.group_origin)
        })
    }

    fn close_new_chat(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(draft) = &mut self.bots.new_chat.draft {
            draft.visible = false;
            draft.creating_bot = false;
            draft.waiting = false;
            if let Some(focus) = &draft.previous_focus {
                window.focus(focus, cx);
                crate::web_panels::keyboard_to_app(window);
            }
        }
        self.bots.new_chat.generation += 1;
        self.dismiss_bot_profile(false, cx);
        cx.notify();
    }

    fn back_to_new_chat_recipients(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(draft) = &mut self.bots.new_chat.draft {
            draft.stage = Stage::Recipients;
            draft.cursor = 0;
            draft.error = None;
        }
        self.reset_new_chat_query(tr!("Start a chat with…"), window, cx);
        cx.notify();
    }

    fn focus_new_chat_query(&self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(draft) = &self.bots.new_chat.draft {
            draft.query.update(cx, |input, cx| input.focus(window, cx));
        }
        crate::web_panels::keyboard_to_app(window);
    }

    fn reset_new_chat_query(
        &self,
        placeholder: &'static str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if let Some(draft) = &self.bots.new_chat.draft {
            draft.query.update(cx, |input, cx| {
                input.set_value("", window, cx);
                input.set_placeholder(placeholder, window, cx);
                input.focus(window, cx);
                crate::web_panels::keyboard_to_app(window);
            });
        }
    }

    fn new_chat_rows(&self, draft: &Draft, cx: &App) -> Vec<Row> {
        let query = draft.query.read(cx).value().trim().to_lowercase();
        if let Stage::Conversations(choices) = &draft.stage {
            return choices
                .iter()
                .filter(|target| target.title.to_lowercase().contains(&query))
                .map(|target| Row {
                    name: target.title.clone(),
                    hint: String::new(),
                    mark: None,
                    choice: Choice::Conversation(target.clone()),
                })
                .collect();
        }
        if matches!(draft.stage, Stage::Group(_)) {
            return Vec::new();
        }
        let mut rows = Vec::new();
        let members = match &draft.stage {
            Stage::Members(ids) => Some(ids.as_slice()),
            _ => None,
        };
        if members.is_none() && query.is_empty() {
            rows.push(Row {
                name: tr!("Create new Bot").into(),
                hint: String::new(),
                mark: None,
                choice: Choice::NewBot,
            });
            if self.bots.groups.available {
                rows.push(Row {
                    name: tr!("Create group chat").into(),
                    hint: String::new(),
                    mark: None,
                    choice: Choice::NewGroup,
                });
            }
        }
        let admin_team = members
            .and_then(|ids| ids.first())
            .and_then(|id| self.new_chat_group_team(id));
        for bot in &self.bots.list {
            if bot.archived_at.is_some()
                || (members.is_some_and(|ids| {
                    let team = self.new_chat_group_team(&bot.id);
                    ids.contains(&bot.id)
                        || bot.privacy.is_some()
                        || team.is_none()
                        || admin_team.is_some_and(|admin| Some(admin) != team)
                }))
                || (!bot.name.to_lowercase().contains(&query)
                    && !bot.role.to_lowercase().contains(&query))
            {
                continue;
            }
            rows.push(Row {
                name: bot.name.clone(),
                hint: match members {
                    Some([]) => tr!("Make admin").into(),
                    Some(_) => tr!("Add to group chat").into(),
                    None => bot.role.clone(),
                },
                mark: Some(bot.id.clone()),
                choice: Choice::Bot(bot.id.clone()),
            });
        }
        if members.is_none()
            && !query.is_empty()
            && !self
                .bots
                .list
                .iter()
                .any(|bot| bot.name.to_lowercase() == query)
        {
            rows.push(Row {
                name: threadbear_core::trf!(
                    "Create new Bot “{name}”",
                    name = draft.query.read(cx).value().trim()
                ),
                hint: String::new(),
                mark: None,
                choice: Choice::NewBot,
            });
        }
        rows
    }

    fn choose_highlighted_recipient(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(draft) = &self.bots.new_chat.draft else {
            return;
        };
        let rows = self.new_chat_rows(draft, cx);
        if let Some(row) = rows.get(draft.cursor.min(rows.len().saturating_sub(1))) {
            self.choose_new_chat(row.choice.clone(), window, cx);
        }
    }

    fn choose_new_chat(&mut self, choice: Choice, window: &mut Window, cx: &mut Context<Self>) {
        if !self.new_chat_current() {
            return;
        }
        let Some(draft) = &mut self.bots.new_chat.draft else {
            return;
        };
        if draft.waiting || draft.creating_bot {
            return;
        }
        draft.error = None;
        match choice {
            Choice::NewBot => {
                let name = draft.query.read(cx).value().trim().to_owned();
                let name = if self
                    .bots
                    .list
                    .iter()
                    .any(|bot| bot.name.eq_ignore_ascii_case(&name))
                {
                    String::new()
                } else {
                    name
                };
                let brief = draft.message.read(cx).value().trim().to_owned();
                if cfg!(target_os = "macos")
                    && self.bots.profile_panel.creation_available
                    && crate::web_runtime::dump(cx)["state"] == "ready"
                {
                    draft.creating_bot = true;
                    self.open_new_chat_creation(name, brief, cx);
                } else {
                    self.close_new_chat(window, cx);
                    self.set_mode(SidebarMode::Bots, cx);
                    self.bots.show_teams = false;
                    self.bots.show_schedules = false;
                    self.bots.groups.visible = false;
                    self.bots.workspace_move.visible = false;
                    self.edit_bot(Edit::New, name, window, cx);
                }
            }
            Choice::NewGroup => {
                draft.stage = Stage::Members(Vec::new());
                self.reset_new_chat_query(tr!("Choose the group admin"), window, cx);
            }
            Choice::Bot(bot) => {
                if let Stage::Members(members) = &mut draft.stage {
                    if !members.contains(&bot) && members.len() < 12 {
                        members.push(bot);
                    }
                    self.reset_new_chat_query(tr!("Who to chat with…"), window, cx);
                } else {
                    self.pick_new_chat_bot(bot, window, cx);
                }
            }
            Choice::Conversation(target) => self.open_new_chat_destination(target, window, cx),
        }
        cx.notify();
    }

    fn pick_new_chat_bot(&mut self, bot: String, window: &mut Window, cx: &mut Context<Self>) {
        let generation = self.bots.new_chat.generation;
        let Some(draft) = &mut self.bots.new_chat.draft else {
            return;
        };
        let session = draft.session;
        draft.waiting = true;
        let client = self.client.clone();
        self.bots.operation += 1;
        let operation = format!(
            "new-chat-{}-{}-{}",
            std::process::id(),
            now_ms(),
            self.bots.operation
        );
        cx.spawn_in(window, async move |entity, cx| {
            let reply = async {
                let value =
                    request(client.clone(), session, "bots.get", json!({ "botId": bot })).await?;
                let mut detail: Details = serde_json::from_value(value)
                    .map_err(|_| tr!("Could not read the Bot's conversations.").to_string())?;
                if detail.bot.id != bot || detail.bot.archived_at.is_some() {
                    return Err(tr!("This Bot is no longer available.").to_string());
                }
                let thread = if detail.conversations.is_empty() {
                    let value = request(
                        client,
                        session,
                        "bots.conversations.create",
                        json!({ "botId": bot, "operationId": operation }),
                    )
                    .await?;
                    detail.conversations.push(
                        serde_json::from_value(value["conversation"].clone())
                            .map_err(|_| tr!("Could not open the new conversation.").to_string())?,
                    );
                    Some(
                        serde_json::from_value::<ThreadSummary>(value["thread"].clone())
                            .map_err(|_| tr!("Could not open the new conversation.").to_string())?,
                    )
                } else {
                    None
                };
                Ok((detail, thread))
            }
            .await;
            entity
                .update_in(cx, |app, window, cx| {
                    if app.bots.new_chat.generation != generation || !app.new_chat_current() {
                        return;
                    }
                    let Some(draft) = &mut app.bots.new_chat.draft else {
                        return;
                    };
                    draft.waiting = false;
                    match reply {
                        Ok((detail, thread)) => {
                            if let Some(thread) = thread {
                                app.store_reply_summary(thread);
                            }
                            app.list_new_chat_conversations(detail, window, cx);
                        }
                        Err(error) => draft.error = Some(error),
                    }
                    cx.notify();
                })
                .ok();
        })
        .detach();
    }

    fn list_new_chat_conversations(
        &mut self,
        detail: Details,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let count = detail.conversations.len();
        let mut destinations: Vec<_> = detail
            .conversations
            .into_iter()
            .filter_map(|row| {
                let summary = self.threads.get(&row.thread_id)?;
                let conversation = row.id?;
                let threadbear_core::inbox::BotLink {
                    conversation_id, ..
                } = summary.bot_link.as_ref()?;
                (workspace::personal_bot(summary) == Some(detail.bot.id.as_str())
                    && conversation_id == &conversation)
                    .then(|| Destination {
                        bot: detail.bot.id.clone(),
                        conversation,
                        thread: row.thread_id,
                        title: summary.title.clone(),
                    })
            })
            .collect();
        let Some(draft) = &mut self.bots.new_chat.draft else {
            return;
        };
        if count == 1 && destinations.len() == 1 {
            if let Some(target) = destinations.pop() {
                self.open_new_chat_destination(target, window, cx);
            }
        } else if destinations.is_empty() {
            draft.error = Some(tr!("Could not open this Bot's conversations.").into());
        } else {
            draft.cursor = 0;
            draft.stage = Stage::Conversations(destinations);
            self.reset_new_chat_query(tr!("Choose a conversation"), window, cx);
        }
    }

    fn open_new_chat_destination(
        &mut self,
        target: Destination,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(draft) = &self.bots.new_chat.draft else {
            return;
        };
        let session = draft.session;
        let text = draft.message.read(cx).value().trim().to_owned();
        let bot = target.bot.clone();
        let matches = move |summary: &ThreadSummary| {
            workspace::personal_bot(summary) == Some(bot.as_str())
                && summary
                    .bot_link
                    .as_ref()
                    .is_some_and(|link| link.conversation_id == target.conversation)
        };
        if !self
            .threads
            .get(&target.thread)
            .is_some_and(|summary| matches(summary))
        {
            if let Some(draft) = &mut self.bots.new_chat.draft {
                draft.error = Some(tr!("This conversation is no longer available.").into());
            }
            return;
        }
        self.bots.selected = Some(target.bot.clone());
        self.bots.show_teams = false;
        self.bots.show_schedules = false;
        self.bots.workspace_move.visible = false;
        self.open_workspace_thread(target.thread.clone(), window, cx);
        if text.is_empty() {
            self.bots.new_chat.draft = None;
            return;
        }
        let composer = self.composer_for(&target.thread, window, cx);
        let Some(pane) = self.pane_for(&target.thread, cx) else {
            composer.update(cx, |composer, cx| {
                composer.restore_draft(crate::composer::RestoreDraft::plain(text, Vec::new()), cx)
            });
            self.bots.new_chat.draft = None;
            return;
        };
        self.bots.new_chat.draft = None;
        let client = self.client.clone();
        // The outbox updates the app, so release this entity before admitting the send.
        let place = self.place();
        let app = cx.entity().downgrade();
        cx.defer(move |cx| {
            let restore = crate::composer::RestoreDraft::plain(text.clone(), Vec::new());
            if client.connected_session() == Some(session)
                && pane.read(cx).summary.id == target.thread
                && matches(&pane.read(cx).summary)
                && app
                    .upgrade()
                    .is_some_and(|app| app.read(cx).place() == place)
            {
                pane.update(cx, |pane, cx| {
                    pane.send_message(
                        text,
                        Vec::new(),
                        crate::thread::MessageContext {
                            answers: Value::Null,
                            page_comments: Vec::new(),
                        },
                        Some(restore),
                        composer.downgrade(),
                        cx,
                    );
                });
            } else {
                composer.update(cx, |composer, cx| composer.restore_draft(restore, cx));
            }
        });
    }

    fn commit_new_chat_group(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.new_chat_current() {
            return;
        }
        let Some(draft) = &self.bots.new_chat.draft else {
            return;
        };
        if draft.waiting {
            return;
        }
        let write = match &draft.stage {
            Stage::Group(write) => write.clone(),
            Stage::Members(members) if members.len() >= 2 => {
                let admin = &members[0];
                let Some(team) = self.new_chat_group_team(admin).map(str::to_owned) else {
                    return;
                };
                let names: Vec<_> = members
                    .iter()
                    .filter_map(|id| {
                        self.bots
                            .list
                            .iter()
                            .find(|bot| &bot.id == id)
                            .map(|bot| bot.name.as_str())
                    })
                    .collect();
                if names.len() != members.len() {
                    return;
                }
                let title = format!("{}, {}", tr!("You"), names.join(", "));
                let title: String = title
                    .chars()
                    .scan(0, |len, ch| {
                        *len += ch.len_utf16();
                        (*len <= 120).then_some(ch)
                    })
                    .collect();
                self.bots.operation += 1;
                let operation = format!(
                    "new-group-{}-{}-{}",
                    std::process::id(),
                    now_ms(),
                    self.bots.operation
                );
                GroupWrite {
                    create: json!({ "title": title, "teamId": team, "memberIds": members, "adminId": admin,
                    "mode": "admin", "ceiling": "ask", "operationId": operation }),
                    post_operation: format!("{operation}-post"),
                    message: draft.message.read(cx).value().trim().to_owned(),
                    group: None,
                }
            }
            _ => return,
        };
        let generation = self.bots.new_chat.generation;
        let session = draft.session;
        if let Some(draft) = &mut self.bots.new_chat.draft {
            draft.waiting = true;
            draft.error = None;
            draft.stage = Stage::Group(write.clone());
        }
        let client = self.client.clone();
        cx.notify();
        cx.spawn_in(window, async move |entity, cx| {
            let mut write = write;
            let result = async {
                let id = if let Some(id) = &write.group { id.clone() } else {
                    let reply = request(client.clone(), session, "bots.groups.create", write.create.clone()).await?;
                    let id = reply["group"]["id"].as_str().ok_or_else(|| tr!("Could not open the new Group.").to_string())?.to_owned();
                    write.group = Some(id.clone());
                    id
                };
                if !write.message.is_empty() {
                    request(client, session, "bots.groups.post",
                        json!({ "groupId": id, "operationId": write.post_operation, "text": write.message })).await?;
                }
                Ok(id)
            }.await;
            entity.update_in(cx, |app, window, cx| {
                if app.bots.new_chat.generation != generation || !app.new_chat_current() { return; }
                match result {
                    Ok(id) => {
                        app.bots.new_chat.draft = None;
                        app.open_workspace_group(id, window, cx);
                        app.load_group_roster(cx);
                    }
                    Err(error) => {
                        if let Some(draft) = &mut app.bots.new_chat.draft {
                            draft.waiting = false;
                            draft.stage = Stage::Group(write);
                            draft.error = Some(error);
                        }
                    }
                }
                cx.notify();
            }).ok();
        }).detach();
    }

    pub(crate) fn render_bots_new_chat(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        if !self.new_chat_current() {
            if let Some(draft) = &mut self.bots.new_chat.draft {
                draft.visible = false;
                draft.creating_bot = false;
                draft.waiting = false;
            }
            return None;
        }
        if let Some(draft) = &mut self.bots.new_chat.draft {
            if std::mem::take(&mut draft.focus_on_render) {
                self.focus_new_chat_query(window, cx);
            }
        }
        let draft = self.bots.new_chat.draft.as_ref()?;
        if draft.creating_bot && self.bots.profile_panel.active() {
            return Some(self.render_original_profile(window, cx));
        }
        let rows = self.new_chat_rows(draft, cx);
        let count = rows.len();
        let busy = draft.waiting || draft.creating_bot;
        let saved_group = matches!(draft.stage, Stage::Group(_));
        let can_group =
            matches!(&draft.stage, Stage::Members(ids) if ids.len() >= 2) || saved_group;
        let has_message = !draft.message.read(cx).value().trim().is_empty();
        let highlight = draft.cursor.min(count.saturating_sub(1));
        let mut list = v_flex()
            .id("new-chat-options")
            .gap(px(2.))
            .overflow_y_scroll()
            .max_h(px(250.));
        for (i, row) in rows.into_iter().enumerate() {
            let id = SharedString::from(format!("new-chat-row-{i}"));
            let picture = row
                .mark
                .as_ref()
                .and_then(|id| self.bots.list.iter().find(|bot| &bot.id == id))
                .and_then(|bot| {
                    marks::picture(
                        &bot.pictures,
                        &bot.avatar,
                        bot.roster_mark.as_ref(),
                        cx.theme().mode.is_dark(),
                        22.,
                    )
                });
            let choice = row.choice;
            let label = row.name;
            list = list.child(
                Button::new(id)
                    .small()
                    .ghost()
                    .w_full()
                    .justify_start()
                    .rounded(px(8.))
                    .h(px(34.))
                    .disabled(busy)
                    .when(i == highlight, |button| button.bg(cx.theme().muted))
                    .tooltip(label.clone())
                    .accessibility_label(label.clone())
                    .children(picture)
                    .child(label)
                    .children((!row.hint.is_empty()).then(|| {
                        div()
                            .ml_auto()
                            .text_xs()
                            .text_color(cx.theme().muted_foreground)
                            .child(row.hint)
                    }))
                    .on_click(cx.listener(move |app, _, window, cx| {
                        app.choose_new_chat(choice.clone(), window, cx)
                    })),
            );
        }
        let send = Button::new("new-chat-send")
            .small()
            .rounded_full()
            .primary()
            .tooltip(tr!("Send message"))
            .accessibility_label(tr!("Send message"))
            .child(crate::icons::symbol("arrow.up").with_size(px(13.)))
            .disabled(!can_group || !has_message || busy)
            .on_click(cx.listener(|app, _, window, cx| app.commit_new_chat_group(window, cx)));
        Some(
            v_flex()
                .id("bots-new-chat")
                .size_full()
                .relative()
                .on_key_down(cx.listener(move |app, ev: &KeyDownEvent, window, cx| {
                    match ev.keystroke.key.as_str() {
                        "escape" if !busy => {
                            app.close_new_chat(window, cx);
                            cx.stop_propagation();
                        }
                        "up" | "down" if !busy && count > 0 => {
                            if let Some(draft) = &mut app.bots.new_chat.draft {
                                if !draft.query.read(cx).focus_handle(cx).is_focused(window) {
                                    return;
                                }
                                draft.cursor = if ev.keystroke.key == "up" {
                                    draft.cursor.saturating_sub(1)
                                } else {
                                    (draft.cursor + 1).min(count - 1)
                                };
                                cx.notify();
                                cx.stop_propagation();
                            }
                        }
                        _ => {}
                    }
                }))
                .child(self.render_new_chat_header(draft, busy, can_group, cx))
                .child(
                    v_flex()
                        .px(px(16.))
                        .py(px(4.))
                        .items_center()
                        .children((count > 0).then(|| {
                            div()
                                .w_full()
                                .max_w(px(550.))
                                .p(px(5.))
                                .border_1()
                                .border_color(cx.theme().border)
                                .rounded(px(12.))
                                .child(list)
                        })),
                )
                .child(div().flex_1())
                .children(
                    draft
                        .error
                        .as_ref()
                        .map(|error| div().px(px(12.)).text_sm().child(error.clone())),
                )
                .children(busy.then(|| div().px(px(12.)).text_sm().child(tr!("Opening…"))))
                .child(
                    div().px(px(12.)).pb(px(10.)).flex().justify_center().child(
                        h_flex()
                            .w_full()
                            .max_w(px(748.))
                            .min_h(px(44.))
                            .gap(px(6.))
                            .px(px(6.))
                            .py(px(3.))
                            .items_end()
                            .border_1()
                            .border_color(cx.theme().border)
                            .rounded(px(22.))
                            .child(
                                div()
                                    .id("new-chat-message")
                                    .test_support()
                                    .flex_1()
                                    .px(px(8.))
                                    .tip(tr!("Message Bot"))
                                    .a11y_role(gpui_kit::Role::GenericContainer)
                                    .aria_label(tr!("Message Bot"))
                                    .child(
                                        Textarea::new(&draft.message)
                                            .appearance(false)
                                            .disabled(busy || saved_group),
                                    ),
                            )
                            .child(send),
                    ),
                )
                .into_any_element(),
        )
    }

    fn render_new_chat_header(
        &self,
        draft: &Draft,
        busy: bool,
        can_group: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let close = Button::new("new-chat-close")
            .small()
            .ghost()
            .accessibility_label(tr!("Close new chat"))
            .tooltip(tr!("Close new chat"))
            .child(crate::icons::symbol("xmark").with_size(px(12.)))
            .disabled(busy)
            .on_click(cx.listener(|app, _, window, cx| app.close_new_chat(window, cx)));
        let title = if matches!(draft.stage, Stage::Conversations(_)) {
            tr!("Choose a conversation")
        } else {
            tr!("To:")
        };
        let back = matches!(draft.stage, Stage::Conversations(_) | Stage::Members(_)).then(|| {
            Button::new("new-chat-back")
                .small()
                .ghost()
                .tooltip(tr!("Back"))
                .accessibility_label(tr!("Back"))
                .child(crate::icons::symbol("chevron.left").with_size(px(12.)))
                .disabled(busy)
                .on_click(
                    cx.listener(|app, _, window, cx| app.back_to_new_chat_recipients(window, cx)),
                )
        });
        let mut recipients = h_flex().gap(px(6.)).flex_1().flex_wrap();
        if let Stage::Members(members) = &draft.stage {
            for (index, id) in members.iter().enumerate() {
                if let Some(bot) = self.bots.list.iter().find(|bot| &bot.id == id) {
                    let remove = id.clone();
                    let label = format!("{} {}", tr!("Remove"), bot.name);
                    let mark = marks::picture(
                        &bot.pictures,
                        &bot.avatar,
                        bot.roster_mark.as_ref(),
                        cx.theme().mode.is_dark(),
                        16.,
                    );
                    recipients = recipients.child(
                        Button::new(SharedString::from(format!("new-chat-member-{id}")))
                            .small()
                            .ghost()
                            .rounded_full()
                            .bg(cx.theme().muted)
                            .tooltip(label.clone())
                            .accessibility_label(label)
                            .children(mark)
                            .child(bot.name.clone())
                            .children(
                                (index == 0).then(|| div().text_color(rgb(0xe69500)).child("★")),
                            )
                            .child("×")
                            .on_click(cx.listener(move |app, _, window, cx| {
                                if let Some(Draft {
                                    stage: Stage::Members(members),
                                    ..
                                }) = &mut app.bots.new_chat.draft
                                {
                                    if members.first() == Some(&remove) {
                                        members.clear();
                                    } else {
                                        members.retain(|id| id != &remove);
                                    }
                                    let prompt = if members.is_empty() {
                                        tr!("Choose the group admin")
                                    } else {
                                        tr!("Who to chat with…")
                                    };
                                    app.reset_new_chat_query(prompt, window, cx);
                                }
                                cx.notify();
                            })),
                    );
                }
            }
        }
        if !matches!(draft.stage, Stage::Group(_)) {
            recipients = recipients.child(
                div()
                    .id("new-chat-recipient")
                    .test_support()
                    .flex_1()
                    .flex_basis(px(115.))
                    .min_w(px(100.))
                    .tip(tr!("Recipient"))
                    .a11y_role(gpui_kit::Role::GenericContainer)
                    .aria_label(tr!("Recipient"))
                    .child(
                        Input::new(&draft.query)
                            .small()
                            .appearance(false)
                            .disabled(busy),
                    ),
            );
        }
        let submit_label = if matches!(draft.stage, Stage::Group(_)) {
            tr!("Retry")
        } else {
            tr!("Create group chat")
        };
        let submit = Button::new("new-chat-create-group")
            .small()
            .primary()
            .rounded_full()
            .label(submit_label)
            .tooltip(submit_label)
            .disabled(busy)
            .on_click(cx.listener(|app, _, window, cx| app.commit_new_chat_group(window, cx)));
        h_flex()
            .px(px(12.))
            .py(px(6.))
            .min_h(px(48.))
            .gap(px(6.))
            .border_b_1()
            .border_color(cx.theme().border)
            .children(back)
            .child(
                div()
                    .text_sm()
                    .text_color(cx.theme().muted_foreground)
                    .child(title),
            )
            .child(recipients)
            .children(can_group.then_some(submit))
            .child(close)
            .into_any_element()
    }

    pub(crate) fn new_chat_creating(&self) -> bool {
        self.new_chat_current()
            && self
                .bots
                .new_chat
                .draft
                .as_ref()
                .is_some_and(|draft| draft.creating_bot)
    }

    pub(super) fn new_chat_creation_closed(&mut self, completed: bool) {
        if self
            .bots
            .new_chat
            .draft
            .as_ref()
            .is_some_and(|draft| draft.creating_bot)
        {
            if completed {
                self.bots.new_chat.draft = None;
            } else if let Some(draft) = &mut self.bots.new_chat.draft {
                draft.creating_bot = false;
                draft.focus_on_render = true;
            }
        }
    }

    pub(super) fn new_chat_creation_error(&mut self, error: String) {
        if let Some(draft) = &mut self.bots.new_chat.draft {
            draft.creating_bot = false;
            draft.focus_on_render = true;
            draft.error = Some(error);
        }
    }
}

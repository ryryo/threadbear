use super::*;
use gpui_kit::component::Selectable as _;

impl Threadbear {
    pub(crate) fn compact_bot_conversation(&self, id: &str) -> bool {
        self.bots_on()
            && self.mode == SidebarMode::Bots
            && self.home_page().is_none()
            && self.open_project().is_none()
            && self.pane.is_some()
            && self
                .open_thread()
                .is_some_and(|thread| thread.id == id && personal_bot(thread).is_some())
    }

    pub(crate) fn compact_bot_workspace(&self) -> bool {
        self.new_chat_current()
            || self.direct_group_is_open()
            || self
                .open_thread()
                .is_some_and(|thread| self.compact_bot_conversation(&thread.id))
    }

    pub(crate) fn bot_chat_name(&self, id: &str) -> Option<&str> {
        let bot = personal_bot(self.threads.get(id)?)?;
        self.bots
            .list
            .iter()
            .find(|profile| profile.id == bot)
            .map(|profile| profile.name.as_str())
    }

    pub(super) fn remember_workspace_conversation(&mut self) {
        if self.home_page().is_some() {
            return;
        }
        if let Some(thread) = self.open_thread() {
            if let Some(bot) = personal_bot(thread) {
                self.bots
                    .workspace_threads
                    .insert(bot.to_owned(), thread.id.clone());
            }
        }
    }

    pub(super) fn workspace_bot(&self) -> Option<&str> {
        if self.home_page().is_none() {
            let thread = self.open_thread()?;
            return personal_bot(thread).or_else(|| {
                self.workspace_task_source(thread)?;
                thread.bot_link.as_ref().map(|link| link.bot_id.as_str())
            });
        }
        self.bots.selected.as_deref()
    }

    pub(super) fn open_workspace_thread(
        &mut self,
        id: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self
            .threads
            .get(&id)
            .and_then(|thread| personal_bot(thread))
            .is_none()
        {
            self.open_thread_from_page(id, window, cx);
            return;
        }
        self.bots.groups.visible = false;
        self.open(id.clone(), window, cx);
        if self.compact_bot_conversation(&id) {
            self.remember_workspace_conversation();
            if let Some(composer) = self.composer(cx) {
                composer.update(cx, |composer, cx| composer.focus(window, cx));
                crate::web_panels::keyboard_to_app(window);
            }
        }
    }

    pub(super) fn open_workspace_bot(
        &mut self,
        id: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.bots.busy || self.bots.editor.is_some() || self.group_edit_in_progress() {
            return;
        }
        self.remember_workspace_conversation();
        let Some(session) = self.client.connected_session() else {
            return;
        };
        let place = self.place();
        self.bots.busy = true;
        self.bots.error = None;
        cx.notify();
        let client = self.client.clone();
        cx.spawn_in(window, async move |this, cx| {
            let reply = call(client, "bots.get", json!({ "botId": id })).await;
            this.update_in(cx, |this, window, cx| {
                this.bots.busy = false;
                cx.notify();
                if this.client.connected_session() != Some(session) || this.place() != place {
                    return;
                }
                let list = match reply {
                    Ok(value) => serde_json::from_value::<Details>(value).ok(),
                    Err(error) => {
                        this.bots.error = Some(error.message);
                        None
                    }
                };
                let Some(list) = list.filter(|list| list.bot.id == id) else {
                    return;
                };
                let remembered = this.bots.workspace_threads.get(&id);
                let target = list
                    .conversations
                    .iter()
                    .find(|row| remembered == Some(&row.thread_id))
                    .or_else(|| (list.conversations.len() == 1).then(|| &list.conversations[0]))
                    .filter(|row| {
                        list.bot.archived_at.is_none()
                            && this
                                .threads
                                .get(&row.thread_id)
                                .is_some_and(|thread| personal_bot(thread) == Some(id.as_str()))
                    });
                if let Some(target) = target {
                    this.bots.groups.visible = false;
                    this.bots.show_teams = false;
                    this.bots.show_schedules = false;
                    this.bots.workspace_move.visible = false;
                    this.bots.selected = Some(id);
                    this.open_workspace_thread(target.thread_id.clone(), window, cx);
                } else {
                    this.set_mode(SidebarMode::Bots, cx);
                    this.select_bot(id, None, cx);
                }
            })
            .ok();
        })
        .detach();
    }

    pub(crate) fn render_bots_list(&mut self, cx: &mut Context<Self>) -> AnyElement {
        let disabled =
            self.bots.busy || self.bots.editor.is_some() || self.group_edit_in_progress();
        let new_bot = Button::new("new-bot")
            .small()
            .ghost()
            .rounded_full()
            .tooltip(tr!("New chat"))
            .accessibility_label(tr!("New chat"))
            .child(crate::icons::symbol("plus").with_size(px(14.)))
            .disabled(disabled)
            .on_click(cx.listener(|this, _, window, cx| this.open_bots_new_chat(window, cx)));
        let primary = self.workspace_primary_chief();
        let can_show_hidden = self.bots.roster.flags_available;
        let show_hidden = can_show_hidden && self.bots.roster.show_hidden;
        let reveal_hidden = can_show_hidden
            && (show_hidden
                || self.workspace_groups().any(|group| group.hidden)
                || self.bots.list.iter().any(|bot| {
                    bot.hidden && bot.archived_at.is_none() && Some(bot.id.as_str()) != primary
                }));
        let header = h_flex()
            .justify_between()
            .items_center()
            .child(
                div()
                    .text_size(px(14.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(tr!("Bots")),
            )
            .children(self.bots.available.then(|| {
                h_flex()
                    .gap(px(4.))
                    .children(reveal_hidden.then(|| self.render_roster_hidden(cx)))
                    .child(self.render_roster_search(cx))
                    .child(new_bot)
            }));
        let query = self.roster_query(cx);
        let match_bot = |bot: &Profile| {
            query.is_empty()
                || bot.name.to_lowercase().contains(&query)
                || bot.role.to_lowercase().contains(&query)
        };
        let mut list = v_flex()
            .id("bots-list")
            .flex_1()
            .min_h_0()
            .overflow_y_scroll()
            .gap(px(3.));
        if let Some(chief) = self
            .bots
            .list
            .iter()
            .find(|bot| Some(bot.id.as_str()) == primary && match_bot(bot))
        {
            list = list.child(self.render_workspace_bot(chief, true, disabled, cx));
        }
        for pinned in [true, false] {
            for group in self.workspace_groups().filter(|group| {
                group.pinned == pinned
                    && if query.is_empty() {
                        !group.hidden
                            || show_hidden
                            || (self.direct_group_is_open()
                                && self.bots.groups.selected.as_deref() == Some(group.id.as_str()))
                    } else {
                        group.title.to_lowercase().contains(&query)
                    }
            }) {
                list = list.child(self.render_workspace_group(group, disabled, cx));
            }
            for bot in self.bots.list.iter().filter(|bot| {
                Some(bot.id.as_str()) != primary
                    && bot.pinned == pinned
                    && match_bot(bot)
                    && (!bot.hidden
                        || (show_hidden && bot.archived_at.is_none())
                        || !query.is_empty()
                        || self.workspace_bot() == Some(bot.id.as_str()))
            }) {
                list = list.child(self.render_workspace_bot(bot, false, disabled, cx));
            }
        }
        v_flex()
            .size_full()
            .gap(px(6.))
            .p(px(12.))
            .child(header)
            .children(self.roster_search_field())
            .child(list)
            .child(self.render_workspace_management(disabled, cx))
            .into_any_element()
    }

    fn render_workspace_bot(
        &self,
        bot: &Profile,
        chief: bool,
        disabled: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let id = bot.id.clone();
        let target = RosterTarget::Bot(id.clone());
        let name = if bot.archived_at.is_some() {
            format!("{} · {}", bot.name, tr!("Archived"))
        } else {
            bot.name.clone()
        };
        let dark = cx.theme().mode.is_dark();
        let selected = !self.bots.groups.visible
            && !self.bots.show_teams
            && !self.bots.show_schedules
            && self.workspace_bot() == Some(id.as_str());
        let content = if chief {
            v_flex()
                .items_center()
                .gap(px(3.))
                .child(
                    div()
                        .relative()
                        .size(px(58.))
                        .children(marks::picture(
                            &bot.pictures,
                            &bot.avatar,
                            bot.roster_mark.as_ref(),
                            dark,
                            58.,
                        ))
                        .child(
                            div().absolute().right(px(0.)).bottom(px(0.)).child(
                                crate::icons::symbol("star.fill")
                                    .with_size(px(14.))
                                    .text_color(style::status_warning(cx)),
                            ),
                        ),
                )
                .child(div().max_w(px(84.)).text_ellipsis().child(name.clone()))
                .children((!bot.role.is_empty()).then(|| {
                    div()
                        .max_w(px(84.))
                        .text_ellipsis()
                        .text_size(px(11.))
                        .text_color(style::secondary_text(cx))
                        .child(bot.role.clone())
                }))
                .children(self.workspace_roster_badge(&target, false, cx))
                .into_any_element()
        } else {
            h_flex()
                .w_full()
                .min_w_0()
                .gap(px(8.))
                .children(marks::roster_picture(bot, dark))
                .child(div().flex_1().min_w_0().text_ellipsis().child(name.clone()))
                .children(self.workspace_roster_badge(&target, bot.pinned, cx))
                .into_any_element()
        };
        let row = Button::new(SharedString::from(format!("bot-{id}")))
            .small()
            .ghost()
            .selected(selected)
            .min_h(px(if chief { 103. } else { 44. }))
            .tooltip(name.clone())
            .accessibility_label(name)
            .disabled(disabled)
            .child(content)
            .on_click(cx.listener(move |this, _, window, cx| {
                this.select_workspace_roster(target.clone(), window, cx)
            }));
        if chief {
            h_flex()
                .justify_center()
                .child(
                    div()
                        .w(px(96.))
                        .child(self.bot_roster_row(row, bot, disabled, cx)),
                )
                .into_any_element()
        } else {
            self.bot_roster_row(row.w_full(), bot, disabled, cx)
        }
    }

    fn render_workspace_management(&self, disabled: bool, cx: &mut Context<Self>) -> AnyElement {
        v_flex()
            .gap(px(8.))
            .border_t_1()
            .border_color(style::hairline(cx))
            .pt(px(10.))
            .child(
                h_flex()
                    .gap(px(4.))
                    .flex_wrap()
                    .children(self.bots.teams_available.then(|| {
                        bot_button("bot-teams", tr!("Teams"), disabled)
                            .ghost()
                            .selected(self.bots.show_teams)
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.remember_workspace_conversation();
                                this.set_mode(SidebarMode::Bots, cx);
                                this.open_bot_teams(cx);
                            }))
                    }))
                    .children(self.bots.groups.available.then(|| {
                        bot_button("bot-groups", tr!("Groups"), disabled)
                            .ghost()
                            .selected(self.bots.groups.visible && !self.direct_group_is_open())
                            .on_click(
                                cx.listener(|this, _, window, cx| this.open_bot_groups(window, cx)),
                            )
                    }))
                    .children(self.bots.schedules_available.then(|| {
                        bot_button("bot-schedules", tr!("Bot schedules"), disabled)
                            .ghost()
                            .selected(self.bots.show_schedules)
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.remember_workspace_conversation();
                                this.set_mode(SidebarMode::Bots, cx);
                                this.open_bot_schedules(cx);
                            }))
                    }))
                    .children(self.bots.workspace_move.available.then(|| {
                        bot_button("move-bot-workspace", tr!("Move Bot workspace"), disabled)
                            .ghost()
                            .selected(self.bots.workspace_move.visible)
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.set_mode(SidebarMode::Bots, cx);
                                this.open_workspace_move(cx);
                            }))
                    })),
            )
            .into_any_element()
    }
}

pub(super) fn personal_bot(thread: &ThreadSummary) -> Option<&str> {
    let link = thread.bot_link.as_ref()?;
    (!thread.is_remote()
        && !thread.is_archived()
        && thread.moving.is_none()
        && link.group_id.is_none()
        && link.task_id.is_none())
    .then_some(link.bot_id.as_str())
}

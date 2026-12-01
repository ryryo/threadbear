use super::*;
use crate::sidebar::{MenuAction, MenuRow};
use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::component::Selectable as _;

#[derive(Default)]
pub(super) struct RosterOperations {
    pub(super) available: bool,
    pub(super) flags_available: bool,
    pub(super) show_hidden: bool,
    search: Option<Entity<InputState>>,
    choosing_thread: bool,
    thread: Option<String>,
}

impl RosterOperations {
    pub(super) fn close_attachment(&mut self) {
        self.choosing_thread = false;
        self.thread = None;
    }
}

impl Threadbear {
    pub(super) fn render_roster_hidden(&self, cx: &mut Context<Self>) -> Button {
        let open = self.bots.roster.show_hidden;
        let label = if open {
            tr!("Hide hidden Bots and Groups")
        } else {
            tr!("Show hidden Bots and Groups")
        };
        Button::new("show-hidden-bots")
            .small()
            .ghost()
            .rounded_full()
            .selected(open)
            .tooltip(label)
            .accessibility_label(label)
            .child(crate::icons::symbol(if open { "eye.slash" } else { "eye" }).with_size(px(14.)))
            .on_click(cx.listener(|this, _, _, cx| {
                this.bots.roster.show_hidden = !this.bots.roster.show_hidden;
                cx.notify();
            }))
    }

    pub(super) fn render_roster_search(&self, cx: &mut Context<Self>) -> Button {
        let open = self.bots.roster.search.is_some();
        let label = if open {
            tr!("Close Bot search")
        } else {
            tr!("Search Bots and Groups")
        };
        Button::new("search-bots-list")
            .small()
            .ghost()
            .rounded_full()
            .tooltip(label)
            .accessibility_label(label)
            .child(
                crate::icons::symbol(if open { "xmark" } else { "magnifyingglass" })
                    .with_size(px(14.)),
            )
            .on_click(cx.listener(|this, _, window, cx| {
                if this.bots.roster.search.take().is_none() {
                    let search = cx.new(|cx| {
                        InputState::new(window, cx).placeholder(tr!("Search Bots and Groups"))
                    });
                    cx.subscribe(&search, |_, _, _: &InputEvent, cx| cx.notify())
                        .detach();
                    search.update(cx, |state, cx| state.focus(window, cx));
                    crate::web_panels::keyboard_to_app(window);
                    this.bots.roster.search = Some(search);
                }
                cx.notify();
            }))
    }

    pub(super) fn roster_search_field(&self) -> Option<AnyElement> {
        self.bots.roster.search.as_ref().map(|state| {
            div()
                .id("bot-roster-query")
                .test_support()
                .a11y_role(gpui_kit::Role::GenericContainer)
                .aria_label(tr!("Search Bots and Groups"))
                .tip(tr!("Search Bots and Groups"))
                .child(Input::new(state).small())
                .into_any_element()
        })
    }

    pub(super) fn roster_query(&self, cx: &App) -> String {
        self.bots
            .roster
            .search
            .as_ref()
            .map_or_else(String::new, |state| {
                state.read(cx).value().trim().to_lowercase()
            })
    }

    fn roster_entry(&self, target: &RosterTarget) -> Option<(u64, bool, bool)> {
        match target {
            RosterTarget::Bot(id) => self
                .bots
                .list
                .iter()
                .find(|bot| bot.id == *id && bot.archived_at.is_none())
                .map(|bot| (bot.revision, bot.pinned, bot.hidden)),
            RosterTarget::Group(id) => self
                .workspace_groups()
                .find(|group| group.id == *id)
                .map(|group| (group.revision, group.pinned, group.hidden)),
        }
    }

    pub(super) fn select_workspace_roster(
        &mut self,
        target: RosterTarget,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if let Some((revision, _, true)) = self.roster_entry(&target) {
            if self.bots.roster.flags_available {
                self.write_roster_flags(
                    target,
                    revision,
                    json!({"hidden": false}),
                    true,
                    window,
                    cx,
                );
                return;
            }
        }
        match target {
            RosterTarget::Bot(id) => self.open_workspace_bot(id, window, cx),
            RosterTarget::Group(id) => self.open_workspace_group(id, window, cx),
        }
    }

    pub(crate) fn write_roster_flags(
        &mut self,
        target: RosterTarget,
        revision: u64,
        flags: Value,
        open: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.bots.roster.flags_available {
            return;
        }
        let (kind, id) = match &target {
            RosterTarget::Bot(id) => ("bot", id),
            RosterTarget::Group(id) => ("group", id),
        };
        let params = json!({ "target": { "kind": kind, "id": id }, "expectedRevision": revision, "flags": flags });
        self.bot_write(
            "bots.roster.flags",
            params,
            After::Roster(target, open),
            window,
            cx,
        );
    }

    pub(super) fn roster_flags_written(
        &mut self,
        target: RosterTarget,
        open: bool,
        value: Value,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        match &target {
            RosterTarget::Bot(id) => {
                let Some(saved) = serde_json::from_value::<Profile>(value["bot"].clone())
                    .ok()
                    .filter(|saved| saved.id == *id)
                else {
                    return;
                };
                if let Some(bot) = self.bots.list.iter_mut().find(|row| row.id == *id) {
                    bot.revision = saved.revision;
                    bot.pinned = saved.pinned;
                    bot.hidden = saved.hidden;
                }
                if let Some(detail) = self
                    .bots
                    .detail
                    .as_mut()
                    .filter(|detail| detail.bot.id == *id)
                {
                    detail.bot.revision = saved.revision;
                    detail.bot.pinned = saved.pinned;
                    detail.bot.hidden = saved.hidden;
                }
            }
            RosterTarget::Group(id) => {
                let Some(saved) = serde_json::from_value::<groups::Group>(value["group"].clone())
                    .ok()
                    .filter(|saved| saved.id == *id)
                else {
                    return;
                };
                self.apply_group_roster_flags(saved);
            }
        }
        if open {
            self.select_workspace_roster(target, window, cx);
        }
    }

    pub(super) fn bot_roster_row(
        &self,
        row: Button,
        bot: &Profile,
        disabled: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let mut rows = Vec::new();
        if self.bots.roster.available && bot.privacy.is_none() && bot.archived_at.is_none() {
            rows.push(MenuRow::item(
                tr!("Duplicate"),
                "square.on.square",
                MenuAction::DuplicateBot(bot.id.clone(), bot.revision),
            ));
        }
        self.roster_row_menu(row, RosterTarget::Bot(bot.id.clone()), disabled, rows, cx)
    }

    pub(super) fn roster_row_menu(
        &self,
        row: Button,
        target: RosterTarget,
        disabled: bool,
        mut rows: Vec<MenuRow>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let id = match &target {
            RosterTarget::Bot(id) | RosterTarget::Group(id) => id,
        };
        let chief = matches!(&target, RosterTarget::Bot(id) if self.workspace_primary_chief() == Some(id.as_str()));
        if self.bots.roster.flags_available && !chief {
            if let Some((revision, pinned, hidden)) = self.roster_entry(&target) {
                rows.push(MenuRow::item(
                    if pinned { tr!("Unpin") } else { tr!("Pin") },
                    "pin",
                    MenuAction::RosterFlags(target.clone(), revision, json!({"pinned": !pinned})),
                ));
                rows.push(MenuRow::item(
                    if hidden {
                        tr!("Show in list")
                    } else {
                        tr!("Hide from list")
                    },
                    "eye",
                    MenuAction::RosterFlags(target.clone(), revision, json!({"hidden": !hidden})),
                ));
            }
        }
        if disabled || rows.is_empty() {
            return row.into_any_element();
        }
        div()
            .id(SharedString::from(format!("bot-menu-{id}")))
            .on_mouse_down(
                MouseButton::Right,
                cx.listener(move |this, ev: &MouseDownEvent, window, cx| {
                    cx.stop_propagation();
                    this.open_menu(None, rows.clone(), ev.position, false, window, cx);
                }),
            )
            .child(row.w_full())
            .into_any_element()
    }

    pub(crate) fn duplicate_bot(
        &mut self,
        bot_id: String,
        revision: u64,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.bot_write(
            "bots.duplicate",
            json!({ "botId": bot_id, "expectedRevision": revision }),
            After::Profile,
            window,
            cx,
        );
    }

    pub(super) fn render_attachment(&self, bot: &Profile, cx: &mut Context<Self>) -> AnyElement {
        let state = &self.bots.roster;
        let busy = self.bots.busy;
        if !state.choosing_thread {
            return bot_button("bot-attach-open", tr!("Attach existing Thread"), busy)
                .on_click(cx.listener(|this, _, _, cx| {
                    this.bots.roster.choosing_thread = true;
                    cx.notify();
                }))
                .into_any_element();
        }

        let choice = state.thread.as_ref().and_then(|id| self.threads.get(id));
        let mut panel = v_flex().gap(px(10.));
        if let Some(thread) = choice {
            let params =
                json!({ "botId": bot.id, "expectedRevision": bot.revision, "threadId": thread.id });
            panel = panel
                .child(thread.title.clone())
                .child(
                    div()
                        .text_color(style::secondary_text(cx))
                        .child(thread.cwd.clone()),
                )
                .child(
                    bot_button("bot-attach-confirm", tr!("Attach this Thread"), busy)
                        .primary()
                        .loading(busy)
                        .on_click(cx.listener(move |this, _, window, cx| {
                            this.bot_write(
                                "bots.conversations.attach",
                                params.clone(),
                                After::Conversation,
                                window,
                                cx,
                            );
                        })),
                );
        } else {
            let mut candidates: Vec<_> = self
                .threads
                .values()
                .filter(|thread| {
                    thread.status == "idle"
                        && thread.bot_link.is_none()
                        && !thread.is_remote()
                        && !thread.is_archived()
                        && thread.sample != Some(true)
                        && thread.on_old_runner != Some(true)
                })
                .collect();
            candidates.sort_by(|a, b| {
                b.last_activity_at
                    .cmp(&a.last_activity_at)
                    .then_with(|| a.id.cmp(&b.id))
            });
            panel = panel.child(if candidates.is_empty() {
                tr!("There are no idle local Threads to attach.")
            } else {
                tr!("Choose the existing Thread for this Bot.")
            });
            for thread in candidates {
                let id = thread.id.clone();
                panel = panel.child(
                    h_flex()
                        .gap(px(8.))
                        .child(
                            bot_button(
                                SharedString::from(format!("bot-attach-{id}")),
                                thread.title.clone(),
                                busy,
                            )
                            .on_click(cx.listener(
                                move |this, _, _, cx| {
                                    this.bots.roster.thread = Some(id.clone());
                                    cx.notify();
                                },
                            )),
                        )
                        .child(
                            div()
                                .truncate()
                                .text_color(style::secondary_text(cx))
                                .child(thread.cwd.clone()),
                        ),
                );
            }
        }
        panel
            .child(
                bot_button("bot-attach-cancel", tr!("Cancel attachment"), busy).on_click(
                    cx.listener(|this, _, _, cx| {
                        this.bots.roster.close_attachment();
                        this.bots.error = None;
                        cx.notify();
                    }),
                ),
            )
            .into_any_element()
    }
}

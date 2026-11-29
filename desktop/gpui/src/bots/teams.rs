use super::*;
use std::collections::HashMap;

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct TeamCard {
    id: String,
    title: String,
    revision: u64,
    member_ids: Vec<String>,
    chief_ids: Vec<String>,
    chief_enabled: bool,
    grant_by_chief: HashMap<String, Value>,
    audit: Vec<TeamChange>,
}

impl TeamCard {
    fn holds_chief_promotions(&self) -> bool {
        !self.chief_enabled && !self.chief_ids.is_empty()
    }
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TeamChange {
    at: String,
    kind: String,
    bot_id: Option<String>,
    reason: Option<String>,
}

impl Threadbear {
    pub(super) fn open_bot_teams(&mut self, cx: &mut Context<Self>) {
        self.bots.workspace_move.visible = false;
        if self.bots.busy || self.bots.editor.is_some() {
            return;
        }
        self.bots.groups.visible = false;
        self.bots.show_schedules = false;
        self.bots.show_teams = true;
        self.load_bot_teams(cx);
    }

    pub(super) fn load_bot_teams(&mut self, cx: &mut Context<Self>) {
        self.bots.busy = true;
        self.bots.error = None;
        cx.notify();
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            let reply = call(client, "bots.teams.list", json!({})).await;
            this.update(cx, |this, cx| {
                this.bots.busy = false;
                match reply {
                    Ok(value) => {
                        match serde_json::from_value::<Vec<TeamCard>>(value["teams"].clone()) {
                            Ok(teams) => {
                                if !teams
                                    .iter()
                                    .any(|team| Some(&team.id) == this.bots.selected_team.as_ref())
                                {
                                    this.bots.selected_team =
                                        teams.first().map(|team| team.id.clone());
                                }
                                this.bots.teams = teams;
                            }
                            Err(_) => {
                                this.bots.error = Some(tr!("Could not read the Bot teams.").into())
                            }
                        }
                    }
                    Err(error) => this.bots.error = Some(error.message),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    pub(super) fn render_bot_permission_limit(
        &self,
        bot: &Profile,
        disabled: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let mut options = h_flex().gap(px(6.)).flex_wrap();
        for (mode, label) in [
            ("ask", tr!("Limit to Ask before edits")),
            ("auto", tr!("Limit to Auto")),
            ("full", tr!("Allow Full access")),
        ] {
            let params =
                json!({ "botId": bot.id, "expectedRevision": bot.revision, "ceiling": mode });
            options = options.child(
                bot_button(
                    SharedString::from(format!("bot-permission-{mode}")),
                    label,
                    disabled,
                )
                .when(bot.permission_ceiling.as_deref() == Some(mode), |button| {
                    button.primary()
                })
                .on_click(cx.listener(move |this, _, window, cx| {
                    this.bot_write(
                        "bots.settings.permissionCeiling",
                        params.clone(),
                        After::Profile,
                        window,
                        cx,
                    )
                })),
            );
        }
        v_flex()
            .gap(px(5.))
            .child(
                div()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(tr!("Permission limit")),
            )
            .child(options)
            .into_any_element()
    }

    pub(super) fn render_bot_teams(&self, cx: &mut Context<Self>) -> AnyElement {
        let mut page = v_flex().gap(px(12.)).max_w(px(720.)).child(
            div()
                .text_size(px(24.))
                .font_weight(FontWeight::SEMIBOLD)
                .child(tr!("Bot teams")),
        );
        let disabled = self.bots.busy || self.bots.editor.is_some();
        let mut tabs = h_flex().gap(px(6.)).flex_wrap().child(
            bot_button("bots-new-team", tr!("New team"), disabled)
                .primary()
                .on_click(cx.listener(|this, _, window, cx| {
                    this.edit_bot(Edit::NewTeam, String::new(), window, cx)
                })),
        );
        for team in &self.bots.teams {
            let id = team.id.clone();
            tabs = tabs.child(
                bot_button(
                    SharedString::from(format!("bot-team-{id}")),
                    team.title.clone(),
                    disabled,
                )
                .when(self.bots.selected_team.as_ref() == Some(&id), |button| {
                    button.primary()
                })
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.bots.selected_team = Some(id.clone());
                    cx.notify();
                })),
            );
        }
        page = page.child(tabs);
        if let Some(editor) = &self.bots.editor {
            return page
                .child(self.render_bot_editor(editor, cx))
                .into_any_element();
        }
        if let Some(team) = self
            .bots
            .teams
            .iter()
            .find(|team| Some(&team.id) == self.bots.selected_team.as_ref())
        {
            page = page.child(self.render_bot_team(team, cx));
        } else if !self.bots.busy {
            page = page.child(tr!(
                "Create a team to appoint a Chief and grant specific management permissions."
            ));
        }
        page.into_any_element()
    }

    fn render_bot_team(&self, team: &TeamCard, cx: &mut Context<Self>) -> AnyElement {
        let busy = self.bots.busy;
        let id = team.id.clone();
        let revision = team.revision;
        let current = team.title.clone();
        let mut actions = h_flex().gap(px(6.)).flex_wrap().child(
            bot_button("bot-team-rename", tr!("Rename team"), busy).on_click(cx.listener(
                move |this, _, window, cx| {
                    this.edit_bot(
                        Edit::RenameTeam(id.clone(), revision),
                        current.clone(),
                        window,
                        cx,
                    )
                },
            )),
        );
        if !team.chief_ids.is_empty() {
            actions = actions.child(self.team_action("bot-chief-enable", if team.chief_enabled { tr!("Turn off Chief tools") } else { tr!("Turn on Chief tools") }, "bots.teams.update",
                json!({ "teamId": team.id, "expectedRevision": team.revision, "chiefEnabled": !team.chief_enabled }), cx));
        }
        let mut page = v_flex().gap(px(10.)).child(actions);
        if team.holds_chief_promotions() {
            page = page.child(div().text_color(style::secondary_text(cx)).child(tr!(
                "To move, add, or replace a Chief, turn on Chief tools first. Turning them on applies saved grants."
            )));
        }
        // The saved first ID is primary, even if its profile is not loaded.
        for (index, chief_id) in team.chief_ids.iter().enumerate() {
            let bot = self.bots.list.iter().find(|bot| &bot.id == chief_id);
            let primary = index == 0;
            let role = if primary {
                tr!("Primary Chief")
            } else {
                tr!("Secondary Chief")
            };
            let name = bot.map_or_else(|| tr!("Unavailable Bot"), |bot| bot.name.as_str());
            let label = format!("{name} · {role}");
            let mut row = h_flex()
                .gap(px(6.))
                .flex_wrap()
                .when(primary, |row| row.child(div().child("★")))
                .child(
                    div()
                        .id(SharedString::from(format!("saved-chief-{chief_id}")))
                        .test_support()
                        .role(gpui_kit::Role::Label)
                        .aria_label(label.clone())
                        .font_weight(FontWeight::SEMIBOLD)
                        .child(label),
                );
            if let Some(bot) = bot.filter(|bot| {
                team.member_ids.contains(&bot.id)
                    && bot.archived_at.is_none()
                    && bot.privacy.is_none()
            }) {
                row = row.children(self.render_chief_tools(team, bot, cx));
            }
            page = page.child(row);
        }
        for bot in &self.bots.list {
            if bot.archived_at.is_some() || team.chief_ids.contains(&bot.id) {
                continue;
            }
            let member = team.member_ids.contains(&bot.id);
            let listed_elsewhere = self
                .bots
                .teams
                .iter()
                .any(|other| other.id != team.id && other.member_ids.contains(&bot.id));
            if listed_elsewhere {
                continue;
            }
            let members: Vec<_> = if member {
                team.member_ids
                    .iter()
                    .filter(|id| *id != &bot.id)
                    .cloned()
                    .collect()
            } else {
                team.member_ids
                    .iter()
                    .cloned()
                    .chain(std::iter::once(bot.id.clone()))
                    .collect()
            };
            let mut row = h_flex()
                .gap(px(6.))
                .flex_wrap()
                .child(div().min_w(px(120.)).child(bot.name.clone()));
            row = row.child(self.team_action(
                SharedString::from(format!("bot-team-member-{}", bot.id)),
                if member {
                    threadbear_core::trf!("Remove {name}", name = bot.name)
                } else {
                    threadbear_core::trf!("Add {name}", name = bot.name)
                },
                "bots.teams.update",
                json!({ "teamId": team.id, "expectedRevision": team.revision, "memberIds": members }),
                cx,
            ));
            if member && bot.privacy.is_none() {
                row = row.children(self.render_chief_tools(team, bot, cx));
            }
            page = page.child(row);
        }
        page.child(self.render_team_history(team, cx))
            .into_any_element()
    }

    fn render_chief_tools(
        &self,
        team: &TeamCard,
        bot: &Profile,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let chief = team.chief_ids.contains(&bot.id);
        let mut actions = h_flex().gap(px(6.)).flex_wrap();
        if chief {
            if team.chief_ids.first() != Some(&bot.id) {
                actions = actions.child(self.team_action(
                    SharedString::from(format!("move-chief-first-{}", bot.id)),
                    threadbear_core::trf!("Move {name} to first", name = bot.name),
                    "bots.teams.setChief",
                    json!({ "teamId": team.id, "expectedRevision": team.revision, "botId": bot.id, "main": true, "primary": true }),
                    cx,
                ));
            }
            if team.chief_ids.len() > 1 {
                actions = actions.child(self.team_action(SharedString::from(format!("remove-chief-{}", bot.id)), threadbear_core::trf!("Remove {name} as Chief", name = bot.name),
                    "bots.teams.setChief", json!({ "teamId": team.id, "expectedRevision": team.revision, "botId": bot.id, "main": false }), cx));
            }
            let edit = Edit::GrantChief(team.id.clone(), team.revision, bot.id.clone());
            let grant = team.grant_by_chief.get(&bot.id).map_or_else(
                || "{}".to_string(),
                |value| serde_json::to_string_pretty(value).unwrap_or_else(|_| "{}".into()),
            );
            return Some(
                actions
                    .child(
                        bot_button(
                            SharedString::from(format!("bot-chief-grants-{}", bot.id)),
                            threadbear_core::trf!("Edit grants for {name}", name = bot.name),
                            self.bots.busy,
                        )
                        .on_click(cx.listener(
                            move |this, _, window, cx| {
                                this.edit_bot(edit.clone(), grant.clone(), window, cx)
                            },
                        )),
                    )
                    .into_any_element(),
            );
        }
        let label = if team.chief_ids.is_empty() {
            threadbear_core::trf!("Make {name} Chief", name = bot.name)
        } else {
            threadbear_core::trf!("Replace Chief with {name}", name = bot.name)
        };
        let mut params = json!({ "teamId": team.id, "expectedRevision": team.revision, "botId": bot.id, "main": true });
        if let Some(old) = team.chief_ids.first() {
            params["replace"] = json!(old);
            actions = actions.child(self.team_action(SharedString::from(format!("add-chief-{}", bot.id)), threadbear_core::trf!("Add {name} as Chief", name = bot.name),
                "bots.teams.setChief", json!({ "teamId": team.id, "expectedRevision": team.revision, "botId": bot.id, "main": true }), cx));
        }
        Some(
            actions
                .child(self.team_action(
                    SharedString::from(format!("bot-make-chief-{}", bot.id)),
                    label,
                    "bots.teams.setChief",
                    params,
                    cx,
                ))
                .into_any_element(),
        )
    }

    fn team_action(
        &self,
        id: impl Into<ElementId>,
        label: impl Into<SharedString>,
        method: &'static str,
        params: Value,
        cx: &mut Context<Self>,
    ) -> Button {
        let disabled = self.bots.busy || !self.can_send_team_action(method, &params);
        bot_button(id, label, disabled).on_click(cx.listener(move |this, _, window, cx| {
            if this.can_send_team_action(method, &params) {
                this.bot_write(method, params.clone(), After::Teams, window, cx);
            }
        }))
    }

    fn can_send_team_action(&self, method: &str, params: &Value) -> bool {
        if method != "bots.teams.setChief" {
            return true;
        }
        // Any main:true role write enables Chief tools in the existing Runner.
        // Never let reorder, add or replace silently activate saved grants.
        self.home_page() == Some(SidebarMode::Bots)
            && self.bots.show_teams
            && self.bots.teams_available
            && self.bots.editor.is_none()
            && self.bots.teams.iter().any(|team| {
                self.bots.selected_team.as_ref() == Some(&team.id)
                    && params["teamId"].as_str() == Some(team.id.as_str())
                    && params["expectedRevision"].as_u64() == Some(team.revision)
                    && (params["main"].as_bool() == Some(false) || !team.holds_chief_promotions())
            })
    }

    fn render_team_history(&self, team: &TeamCard, cx: &App) -> AnyElement {
        let mut history = v_flex().gap(px(4.)).child(
            div()
                .font_weight(FontWeight::SEMIBOLD)
                .child(tr!("Changes")),
        );
        for event in team.audit.iter().rev() {
            let who = event
                .bot_id
                .as_ref()
                .and_then(|id| self.bots.list.iter().find(|bot| &bot.id == id))
                .map(|bot| bot.name.as_str());
            let title = match event.kind.as_str() {
                "created" => tr!("Created team"),
                "membership" => tr!("Updated team settings"),
                "chief" => tr!("Changed Chief role"),
                "grants" => tr!("Changed management grants"),
                "bot-created" => tr!("Created Bot"),
                "bot-updated" => tr!("Updated Bot"),
                "bot-stopped" => tr!("Stopped Bot"),
                _ => tr!("Updated team"),
            };
            let line = if let Some(name) = who {
                threadbear_core::trf!(
                    "{title} for {name} · {at}",
                    title = title,
                    name = name,
                    at = event.at
                )
            } else {
                threadbear_core::trf!("{title} · {at}", title = title, at = event.at)
            };
            history = history.child(div().text_color(style::secondary_text(cx)).child(line));
            if let Some(reason) = &event.reason {
                history = history.child(div().child(reason.clone()));
            }
        }
        history.into_any_element()
    }
}

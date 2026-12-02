use super::*;
use std::collections::HashMap;
use std::sync::Arc;
use threadbear_client::runner::{Client, RpcError};

pub(super) async fn team_request(
    client: Arc<Client>,
    session: u64,
    method: &'static str,
    params: Value,
) -> Result<Value, RpcError> {
    crate::RT
        .spawn(async move { client.call_for_session(session, method, params).await })
        .await
        .map_err(|error| RpcError {
            code: -1,
            message: error.to_string(),
            data: None,
        })?
}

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

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TeamChange {
    at: String,
    kind: String,
    bot_id: Option<String>,
    reason: Option<String>,
}

// DS-Bot settings.js groups the ordered Main Bots and the roster in separate
// SetSection cards. Keep those rows in the native owner view, with the existing
// Chief grant editor opened from its Chief's row.
fn team_card(title: impl Into<SharedString>, rows: Vec<AnyElement>, cx: &App) -> AnyElement {
    let mut card = v_flex()
        .w_full()
        .rounded(px(10.))
        .border_1()
        .border_color(style::card_border(cx))
        .bg(style::card_background(cx));
    for (index, row) in rows.into_iter().enumerate() {
        card = card.child(
            div()
                .min_h(px(48.))
                .px(px(16.))
                .py(px(10.))
                .when(index > 0, |row| {
                    row.border_t_1().border_color(style::hairline(cx))
                })
                .child(row),
        );
    }
    v_flex()
        .gap(px(6.))
        .child(
            div()
                .text_size(px(13.))
                .font_weight(FontWeight::SEMIBOLD)
                .child(title.into()),
        )
        .child(card)
        .into_any_element()
}

fn team_bot_identity(bot: &Profile, cx: &App) -> Div {
    let avatar = marks::picture(
        &bot.pictures,
        &bot.avatar,
        bot.roster_mark.as_ref(),
        cx.theme().is_dark(),
        28.,
    );
    h_flex()
        .flex_1()
        .min_w(px(140.))
        .gap(px(10.))
        .child(div().size(px(28.)).flex_none().children(avatar))
        .child(
            v_flex()
                .min_w_0()
                .child(div().text_ellipsis().child(bot.name.clone()))
                .when(!bot.role.is_empty(), |row| {
                    row.child(
                        div()
                            .text_ellipsis()
                            .text_size(px(12.))
                            .text_color(style::secondary_text(cx))
                            .child(bot.role.clone()),
                    )
                }),
        )
}

impl Threadbear {
    pub(super) fn open_bot_teams(&mut self, cx: &mut Context<Self>) {
        self.bots.workspace_move.visible = false;
        if self.bots.busy || self.bots.editor.is_some() {
            return;
        }
        self.dismiss_conversation_memory(cx);
        self.bots.groups.visible = false;
        self.bots.show_schedules = false;
        self.bots.show_teams = true;
        self.bots.error = None;
        self.load_bot_teams(cx);
    }

    pub(super) fn bot_teams_ready(&self) -> bool {
        self.bots.teams_session.is_some()
            && self.bots.teams_session == self.client.connected_session()
    }

    pub(super) fn load_bot_teams(&mut self, cx: &mut Context<Self>) {
        let Some(session) = self.client.connected_session() else {
            return;
        };
        if self
            .bots
            .teams_request
            .is_some_and(|(running, _)| running == session)
        {
            return;
        }
        self.bots.list_request += 1;
        let request = self.bots.list_request;
        self.bots.teams_session = None;
        self.bots.teams_request = Some((session, request));
        cx.notify();
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            let reply = futures::try_join!(
                team_request(
                    client.clone(),
                    session,
                    "bots.list",
                    json!({ "includeRosterMarks": true })
                ),
                team_request(client, session, "bots.teams.list", json!({})),
            );
            this.update(cx, |this, cx| {
                if this.bots.teams_request != Some((session, request)) {
                    return;
                }
                this.bots.teams_request = None;
                if this.client.connected_session() != Some(session) {
                    cx.notify();
                    return;
                }
                match reply {
                    Ok((roster, value)) => {
                        match serde_json::from_value::<Vec<TeamCard>>(value["teams"].clone()) {
                            Ok(teams) if this.apply_bot_list(roster, session, request) => {
                                if !teams
                                    .iter()
                                    .any(|team| Some(&team.id) == this.bots.selected_team.as_ref())
                                {
                                    this.bots.selected_team =
                                        teams.first().map(|team| team.id.clone());
                                }
                                this.bots.teams = teams;
                                this.bots.teams_session = Some(session);
                            }
                            _ => {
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
        let disabled = self.bots.busy || self.bots.editor.is_some() || !self.bot_teams_ready();
        let mut page = v_flex().gap(px(12.)).max_w(px(720.)).child(
            h_flex()
                .justify_between()
                .items_center()
                .flex_wrap()
                .gap(px(12.))
                .child(
                    div()
                        .text_size(px(22.))
                        .font_weight(FontWeight::SEMIBOLD)
                        .child(tr!("Bot teams")),
                )
                .child(
                    bot_button("bots-new-team", tr!("New team"), disabled)
                        .primary()
                        .on_click(cx.listener(|this, _, window, cx| {
                            this.edit_bot(Edit::NewTeam(Vec::new()), String::new(), window, cx)
                        })),
                ),
        );
        let mut tabs = h_flex().gap(px(6.)).flex_wrap();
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
        if !self.bots.teams.is_empty() {
            page = page.child(tabs);
        }
        if !self.bot_teams_ready() {
            page = if self.bots.teams_request.is_some() {
                page.child(tr!("Waiting for the Runner…"))
            } else {
                page.child(
                    bot_button("reload-bot-teams", tr!("Reload teams"), self.bots.busy).on_click(
                        cx.listener(|this, _, _, cx| {
                            this.bots.error = None;
                            this.load_bot_teams(cx);
                        }),
                    ),
                )
            };
            if self.bots.editor.is_none() {
                return page.into_any_element();
            }
        }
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

    fn unassigned_team_bots(&self) -> impl Iterator<Item = &Profile> {
        self.bots.list.iter().filter(|bot| {
            bot.archived_at.is_none()
                && !self
                    .bots
                    .teams
                    .iter()
                    .any(|team| team.member_ids.contains(&bot.id))
        })
    }

    pub(super) fn team_draft_can_save(&self, picks: &[(String, String)]) -> bool {
        self.bot_teams_ready()
            && picks
                .iter()
                .all(|(id, _)| self.unassigned_team_bots().any(|bot| &bot.id == id))
    }

    fn toggle_team_member(&mut self, id: &str, label: &str, cx: &mut Context<Self>) {
        if self.bots.busy || !self.bot_teams_ready() {
            return;
        }
        if let Some(Edit::NewTeam(picks)) = self.bots.editor.as_mut().map(|editor| &mut editor.kind)
        {
            if let Some(at) = picks.iter().position(|(picked, _)| picked == id) {
                picks.remove(at);
            } else {
                picks.push((id.to_owned(), label.to_owned()));
            }
            self.bots.error = None;
            cx.notify();
        }
    }

    pub(super) fn render_team_member_picker(
        &self,
        members: &[(String, String)],
        cx: &mut Context<Self>,
    ) -> AnyElement {
        if !self.bot_teams_ready() {
            return div().into_any_element();
        }
        let mut choices = Vec::new();
        for (id, name) in members {
            if self.unassigned_team_bots().any(|bot| &bot.id == id) {
                continue;
            }
            let (id, name) = (id.clone(), name.clone());
            choices.push(
                h_flex()
                    .gap(px(10.))
                    .justify_between()
                    .flex_wrap()
                    .child(div().text_color(style::secondary_text(cx)).child(
                        threadbear_core::trf!("{name} is no longer available", name = name),
                    ))
                    .child(
                        bot_button(
                            SharedString::from(format!("select-team-member-{id}")),
                            threadbear_core::trf!("Deselect unavailable Bot {name}", name = name),
                            self.bots.busy,
                        )
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.toggle_team_member(&id, &name, cx)
                        })),
                    )
                    .into_any_element(),
            );
        }
        for bot in self.unassigned_team_bots() {
            let id = bot.id.clone();
            let name = bot.name.clone();
            let selected = members.iter().any(|(member, _)| member == &id);
            let label = if selected {
                threadbear_core::trf!("Deselect {name}", name = bot.name)
            } else {
                threadbear_core::trf!("Select {name}", name = bot.name)
            };
            choices.push(
                h_flex()
                    .gap(px(10.))
                    .flex_wrap()
                    .child(team_bot_identity(bot, cx))
                    .child(
                        bot_button(
                            SharedString::from(format!("select-team-member-{id}")),
                            label,
                            self.bots.busy,
                        )
                        .when(selected, |button| button.primary())
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.toggle_team_member(&id, &name, cx)
                        })),
                    )
                    .into_any_element(),
            );
        }
        if choices.is_empty() {
            choices.push(div().child(tr!("No unassigned Bots.")).into_any_element());
        }
        team_card(tr!("Team members"), choices, cx)
    }

    fn render_bot_team(&self, team: &TeamCard, cx: &mut Context<Self>) -> AnyElement {
        let busy = self.bots.busy;
        let id = team.id.clone();
        let revision = team.revision;
        let current = team.title.clone();
        let name = h_flex()
            .justify_between()
            .gap(px(10.))
            .flex_wrap()
            .child(div().child(team.title.clone()))
            .child(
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
        let members: Vec<_> = team
            .member_ids
            .iter()
            .filter_map(|id| self.bots.list.iter().find(|bot| &bot.id == id))
            .collect();
        let mut membership: Vec<_> = members
            .iter()
            .map(|bot| self.render_team_member(team, bot, true, cx))
            .collect();
        if membership.is_empty() {
            membership.push(
                div()
                    .child(tr!("This team has no members."))
                    .into_any_element(),
            );
        }
        let available: Vec<_> = self
            .unassigned_team_bots()
            .map(|bot| self.render_team_member(team, bot, false, cx))
            .collect();
        v_flex()
            .gap(px(18.))
            .child(team_card(
                tr!("Team name"),
                vec![name.into_any_element()],
                cx,
            ))
            .child(self.render_team_chiefs(team, &members, cx))
            .child(team_card(tr!("Team members"), membership, cx))
            .when(!available.is_empty(), |page| {
                page.child(team_card(tr!("Unassigned Bots"), available, cx))
            })
            .child(self.render_team_history(team, cx))
            .into_any_element()
    }

    fn render_team_member(
        &self,
        team: &TeamCard,
        bot: &Profile,
        member: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let mut row = h_flex()
            .gap(px(10.))
            .justify_between()
            .items_center()
            .flex_wrap()
            .child(team_bot_identity(bot, cx));
        if team.chief_ids.contains(&bot.id) {
            row = row.child(
                div()
                    .text_color(style::secondary_text(cx))
                    .child(tr!("Chief")),
            );
        } else {
            let mut members = team.member_ids.clone();
            let label = if member {
                members.retain(|id| id != &bot.id);
                threadbear_core::trf!("Remove {name}", name = bot.name)
            } else {
                members.push(bot.id.clone());
                threadbear_core::trf!("Add {name}", name = bot.name)
            };
            row = row.child(self.team_action(
                SharedString::from(format!("bot-team-member-{}", bot.id)),
                label,
                "bots.teams.update",
                json!({ "teamId": team.id, "expectedRevision": team.revision, "memberIds": members }),
                cx,
            ));
        }
        row.into_any_element()
    }

    fn render_team_chiefs(
        &self,
        team: &TeamCard,
        members: &[&Profile],
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let mut rows = Vec::new();
        if !team.chief_ids.is_empty() {
            let (state, label) = if team.chief_enabled {
                (tr!("Chief tools are on"), tr!("Turn off Chief tools"))
            } else {
                (tr!("Chief tools are off"), tr!("Turn on Chief tools"))
            };
            rows.push(h_flex().gap(px(10.)).justify_between().items_center().flex_wrap()
                .child(state)
                .child(self.team_action(
                    "bot-chief-enable",
                    label,
                    "bots.teams.update",
                    json!({ "teamId": team.id, "expectedRevision": team.revision, "chiefEnabled": !team.chief_enabled }),
                    cx,
                ))
                .into_any_element());
        }
        for id in &team.chief_ids {
            if let Some(bot) = members.iter().find(|bot| &bot.id == id) {
                let primary = team.chief_ids.first() == Some(id);
                rows.push(
                    h_flex()
                        .gap(px(10.))
                        .justify_between()
                        .items_center()
                        .flex_wrap()
                        .child(team_bot_identity(bot, cx))
                        .when(primary, |row| {
                            row.child(
                                div()
                                    .text_color(style::secondary_text(cx))
                                    .child(tr!("Primary Chief")),
                            )
                        })
                        .child(self.render_chief_tools(team, bot, cx))
                        .into_any_element(),
                );
            }
        }
        for bot in members.iter().filter(|bot| {
            bot.archived_at.is_none() && bot.privacy.is_none() && !team.chief_ids.contains(&bot.id)
        }) {
            rows.push(
                h_flex()
                    .gap(px(10.))
                    .justify_between()
                    .items_center()
                    .flex_wrap()
                    .child(team_bot_identity(bot, cx))
                    .child(self.render_chief_tools(team, bot, cx))
                    .into_any_element(),
            );
        }
        if rows.is_empty() {
            rows.push(
                div()
                    .child(tr!("No Team members can be appointed Chief."))
                    .into_any_element(),
            );
        }
        team_card(tr!("Chiefs"), rows, cx)
    }

    pub(super) fn team_has_chief(&self, team: &str, chief: &str) -> bool {
        self.bots
            .teams
            .iter()
            .any(|item| item.id == team && item.chief_ids.iter().any(|id| id == chief))
    }

    fn render_chief_tools(
        &self,
        team: &TeamCard,
        bot: &Profile,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let chief = team.chief_ids.contains(&bot.id);
        let mut actions = h_flex().gap(px(6.)).flex_wrap();
        if chief {
            if team.chief_ids.first() != Some(&bot.id) {
                actions = actions.child(self.team_action(
                    SharedString::from(format!("bot-primary-chief-{}", bot.id)),
                    threadbear_core::trf!("Make {name} primary Chief", name = bot.name),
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
            let team_id = team.id.clone();
            let chief_id = bot.id.clone();
            let grant = team.grant_by_chief.get(&bot.id).map_or_else(
                || "{}".to_string(),
                |value| serde_json::to_string_pretty(value).unwrap_or_else(|_| "{}".into()),
            );
            return actions
                .child(
                    bot_button(
                        SharedString::from(format!("bot-chief-grants-{}", bot.id)),
                        threadbear_core::trf!("Edit grants for {name}", name = bot.name),
                        self.bots.busy,
                    )
                    .on_click(cx.listener(move |this, _, window, cx| {
                        if this.uses_original_chief_grants(cx) {
                            this.open_original_chief_grants(team_id.clone(), chief_id.clone(), cx);
                        } else {
                            this.edit_bot(edit.clone(), grant.clone(), window, cx);
                        }
                    })),
                )
                .into_any_element();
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
        actions
            .child(self.team_action(
                SharedString::from(format!("bot-make-chief-{}", bot.id)),
                label,
                "bots.teams.setChief",
                params,
                cx,
            ))
            .into_any_element()
    }

    fn team_action(
        &self,
        id: impl Into<ElementId>,
        label: impl Into<SharedString>,
        method: &'static str,
        params: Value,
        cx: &mut Context<Self>,
    ) -> Button {
        bot_button(id, label, self.bots.busy).on_click(cx.listener(move |this, _, window, cx| {
            this.bot_write(method, params.clone(), After::Teams, window, cx);
        }))
    }

    fn render_team_history(&self, team: &TeamCard, cx: &App) -> AnyElement {
        let mut history = Vec::new();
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
            history.push(
                v_flex()
                    .gap(px(4.))
                    .child(
                        div()
                            .text_size(px(12.))
                            .text_color(style::secondary_text(cx))
                            .child(line),
                    )
                    .children(
                        event
                            .reason
                            .as_ref()
                            .map(|reason| div().child(reason.clone())),
                    )
                    .into_any_element(),
            );
        }
        team_card(tr!("Changes"), history, cx)
    }
}

use super::*;
use gpui_kit::component::{input::InputEvent, Selectable as _};

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Group {
    pub(super) id: String,
    pub(super) title: String,
    team_id: String,
    pub(super) revision: u64,
    #[serde(default)]
    pub(super) pinned: bool,
    #[serde(default)]
    pub(super) hidden: bool,
    pub(super) member_ids: Vec<String>,
    admin_id: Option<String>,
    mode: String,
    ceiling: String,
    archived_at: Option<String>,
    notice: Option<String>,
    work_folder: Option<String>,
    #[serde(default)]
    auto_memory: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Team {
    id: String,
    title: String,
    member_ids: Vec<String>,
    #[serde(default)]
    chief_ids: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Roster {
    groups: Vec<Group>,
    teams: Vec<Team>,
    #[serde(default)]
    can_clear_admin: bool,
}

#[derive(Deserialize)]
struct Detail {
    group: Group,
    round: Option<Round>,
    frozen: bool,
    queued: u64,
    events: Vec<Row>,
    #[serde(default)]
    tasks: Vec<Task>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Task {
    id: String,
    thread_id: String,
    title: String,
    status: String,
}

#[derive(Deserialize)]
struct Round {
    slots: Vec<Slot>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Slot {
    call_id: String,
    name: String,
    status: String,
    thread_id: Option<String>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Row {
    seq: u64,
    kind: String,
    member_id: Option<String>,
    author_name: Option<String>,
    text: Option<String>,
    result: Option<Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SearchPage {
    events: Vec<Row>,
    #[serde(default)]
    has_more: bool,
}

struct Search {
    query: String,
    page: SearchPage,
}

struct Draft {
    operation: String,
    old: Option<Group>,
    title: Entity<TextareaState>,
    notice: Entity<TextareaState>,
    work_folder: Option<String>,
    picking_folder: bool,
    auto_memory: bool,
    team_id: String,
    members: Vec<String>,
    admin: Option<String>,
    mode: String,
    ceiling: String,
}

struct Fields {
    post: Entity<TextareaState>,
    search: Entity<TextareaState>,
}

#[derive(Default)]
pub(super) struct GroupsState {
    pub(super) available: bool,
    pub(super) settings_available: bool,
    pub(super) visible: bool,
    roster: Option<Roster>,
    roster_session: Option<u64>,
    roster_load: u64,
    direct: bool,
    pub(super) selected: Option<String>,
    detail: Option<Detail>,
    fields: Option<Fields>,
    draft: Option<Draft>,
    note: Option<(u64, Entity<TextareaState>)>,
    found: Option<Search>,
    reply: Option<(u64, String)>,
    pending_post: Option<(String, String, String)>,
    unsent: std::collections::HashMap<String, String>,
    loading: bool,
    dirty: bool,
}

impl Threadbear {
    pub(super) fn direct_group_is_open(&self) -> bool {
        self.home_page() == Some(SidebarMode::Bots)
            && self.bots.groups.visible
            && self.bots.groups.direct
    }

    pub(super) fn group_edit_in_progress(&self) -> bool {
        self.home_page() == Some(SidebarMode::Bots)
            && self.bots.groups.visible
            && (self.bots.groups.draft.is_some() || self.bots.groups.note.is_some())
    }

    fn workspace_group_catalog(&self) -> Option<&Roster> {
        let groups = &self.bots.groups;
        (groups.available
            && groups.roster_session.is_some()
            && groups.roster_session == self.client.connected_session())
        .then_some(groups.roster.as_ref())
        .flatten()
    }

    fn workspace_group_team<'a>(&self, roster: &'a Roster) -> Option<&'a Team> {
        if self.home_page() == Some(SidebarMode::Bots) && self.bots.groups.visible {
            if let Some(group) = roster
                .groups
                .iter()
                .find(|g| Some(&g.id) == self.bots.groups.selected.as_ref())
            {
                return roster.teams.iter().find(|team| team.id == group.team_id);
            }
        }
        if let Some(bot) = self.workspace_bot() {
            return roster
                .teams
                .iter()
                .find(|team| team.member_ids.iter().any(|id| id == bot));
        }
        // The Runner lists the unassigned Workspace before the named teams.
        roster.teams.first()
    }

    pub(super) fn workspace_primary_chief(&self) -> Option<&str> {
        let roster = self.workspace_group_catalog()?;
        self.workspace_group_team(roster)?
            .chief_ids
            .first()
            .map(String::as_str)
    }

    pub(super) fn workspace_team_contains(&self, bot: &str) -> bool {
        self.workspace_group_catalog()
            .and_then(|roster| self.workspace_group_team(roster))
            .is_some_and(|team| team.member_ids.iter().any(|id| id == bot))
    }

    pub(super) fn workspace_groups(&self) -> impl Iterator<Item = &Group> {
        let roster = self.workspace_group_catalog();
        let team = roster.and_then(|roster| self.workspace_group_team(roster));
        roster
            .into_iter()
            .flat_map(|roster| roster.groups.iter())
            .filter(move |group| {
                group.archived_at.is_none() && team.is_some_and(|team| team.id == group.team_id)
            })
    }

    pub(super) fn apply_group_roster_flags(&mut self, group: Group) {
        if let Some(roster) = &mut self.bots.groups.roster {
            if let Some(row) = roster.groups.iter_mut().find(|row| row.id == group.id) {
                *row = group.clone();
            }
        }
        if let Some(detail) = &mut self.bots.groups.detail {
            if detail.group.id == group.id {
                detail.group = group;
            }
        }
    }

    pub(super) fn render_workspace_group(
        &self,
        group: &Group,
        disabled: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let id = group.id.clone();
        let mut marks = h_flex().flex_none().gap(px(1.));
        for member in group
            .member_ids
            .iter()
            .filter_map(|id| self.bots.list.iter().find(|bot| bot.id == *id))
            .take(3)
        {
            marks = marks.children(marks::picture(
                &member.pictures,
                &member.avatar,
                member.roster_mark.as_ref(),
                cx.theme().mode.is_dark(),
                16.,
            ));
        }
        let target = RosterTarget::Group(id.clone());
        let select = target.clone();
        let row = Button::new(SharedString::from(format!("workspace-group-{id}")))
            .small()
            .ghost()
            .w_full()
            .min_h(px(44.))
            .selected(
                self.direct_group_is_open() && self.bots.groups.selected.as_ref() == Some(&id),
            )
            .tooltip(group.title.clone())
            .accessibility_label(group.title.clone())
            .disabled(disabled)
            .child(
                h_flex()
                    .w_full()
                    .min_w_0()
                    .gap(px(8.))
                    .child(marks)
                    .child(
                        div()
                            .min_w_0()
                            .flex_1()
                            .text_ellipsis()
                            .child(group.title.clone()),
                    )
                    .children(self.workspace_roster_badge(&target, group.pinned, cx)),
            )
            .on_click(cx.listener(move |this, _, window, cx| {
                this.select_workspace_roster(select.clone(), window, cx)
            }));
        self.roster_row_menu(row, target, disabled, Vec::new(), cx)
    }

    pub(super) fn active_group_memory_origin(&self) -> Option<(String, u64)> {
        let groups = &self.bots.groups;
        let group = &groups.detail.as_ref()?.group;
        (groups.visible
            && groups.draft.is_none()
            && groups.selected.as_deref() == Some(group.id.as_str())
            && group.archived_at.is_none()
            && !self.bots.profile_panel.active())
        .then(|| (group.id.clone(), group.revision))
    }

    pub(super) fn group_memory_composer_focus(&self, cx: &App) -> Option<FocusHandle> {
        self.bots
            .groups
            .fields
            .as_ref()
            .map(|fields| fields.post.read(cx).focus_handle(cx))
    }

    pub(super) fn focus_group_memory_composer(&self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(fields) = &self.bots.groups.fields {
            fields.post.update(cx, |state, cx| state.focus(window, cx));
            crate::web_panels::keyboard_to_app(window);
        }
    }

    pub(super) fn group_title(&self, id: &str) -> Option<&str> {
        self.bots
            .groups
            .roster
            .as_ref()?
            .groups
            .iter()
            .find(|group| group.id == id)
            .map(|group| group.title.as_str())
    }

    pub(super) fn open_group_from_thread(
        &mut self,
        id: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.open_workspace_group(id, window, cx);
    }

    pub(super) fn open_bot_groups(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.show_groups(false, window, cx);
        self.load_group_roster(cx);
    }

    pub(super) fn open_workspace_group(
        &mut self,
        id: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.bots.busy || self.bots.editor.is_some() || self.group_edit_in_progress() {
            return;
        }
        self.unfold_threads(cx);
        self.show_groups(true, window, cx);
        if self.bots.groups.selected.as_ref() == Some(&id) {
            self.refresh_group(cx);
        } else {
            self.select_group(id, window, cx);
        }
        self.focus_group_memory_composer(window, cx);
    }

    pub(super) fn new_chat_group_team(&self, bot_id: &str) -> Option<&str> {
        self.workspace_group_catalog()?
            .teams
            .iter()
            .find(|team| team.member_ids.iter().any(|member| member == bot_id))
            .map(|team| team.id.as_str())
    }

    fn show_groups(&mut self, direct: bool, window: &mut Window, cx: &mut Context<Self>) {
        self.remember_workspace_conversation();
        self.set_mode(SidebarMode::Bots, cx);
        self.bots.workspace_move.visible = false;
        self.bots.show_teams = false;
        self.bots.show_schedules = false;
        self.bots.groups.visible = true;
        self.bots.groups.direct = direct;
        self.bots.error = None;
        if self.bots.groups.fields.is_none() {
            let post = cx.new(|cx| {
                TextareaState::new(window, cx)
                    .auto_grow(2, 8)
                    .placeholder(tr!("Message the Group"))
            });
            let search = cx.new(|cx| {
                TextareaState::new(window, cx)
                    .auto_grow(1, 2)
                    .placeholder(tr!("Search Group history"))
            });
            crate::unsent::watch(&post, "a Group message being written", cx);
            cx.subscribe_in(&post, window, |this, _, event: &InputEvent, window, cx| {
                if matches!(event, InputEvent::PressEnter { shift: false, .. })
                    && this.direct_group_is_open()
                {
                    this.post_to_group(window, cx);
                }
            })
            .detach();
            self.bots.groups.fields = Some(Fields { post, search });
        }
        if let Some(fields) = &self.bots.groups.fields {
            fields.post.update(cx, |state, cx| {
                state.set_auto_grow(if direct { 1 } else { 2 }, 8, cx);
                state.set_submit_on_enter(direct, cx);
            });
        }
    }

    pub(super) fn load_group_roster(&mut self, cx: &mut Context<Self>) {
        let Some(session) = self.client.connected_session() else {
            return;
        };
        self.bots.groups.roster_load += 1;
        let request = self.bots.groups.roster_load;
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            let result = call(client, "bots.groups.list", json!({"optionalAdmin": true})).await;
            this.update(cx, |this, cx| {
                if this.client.connected_session() != Some(session)
                    || this.bots.groups.roster_load != request
                {
                    return;
                }
                match result {
                    Ok(value) => match serde_json::from_value::<Roster>(value) {
                        Ok(roster) => {
                            let groups = &mut this.bots.groups;
                            if groups.visible
                                && !groups.direct
                                && !roster
                                    .groups
                                    .iter()
                                    .any(|g| Some(&g.id) == groups.selected.as_ref())
                            {
                                groups.selected = roster.groups.first().map(|g| g.id.clone());
                            }
                            groups.roster = Some(roster);
                            groups.roster_session = Some(session);
                            this.refresh_group(cx);
                        }
                        Err(_) => this.bots.error = Some(tr!("Could not read the Groups.").into()),
                    },
                    Err(error) => this.bots.error = Some(error.message),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    pub(crate) fn note_group_settings_updated(&mut self, cx: &mut Context<Self>) {
        if self.mode == SidebarMode::Bots && self.bots.groups.available {
            self.load_group_roster(cx);
        }
    }

    pub(crate) fn note_group_thread_update(
        &mut self,
        thread: &ThreadSummary,
        cx: &mut Context<Self>,
    ) {
        let id = thread
            .bot_link
            .as_ref()
            .and_then(|link| link.group_id.as_deref());
        if id.is_some() && id == self.bots.groups.selected.as_deref() {
            self.refresh_group(cx);
        }
    }

    pub(super) fn refresh_group(&mut self, cx: &mut Context<Self>) {
        let session = self.client.connected_session();
        let groups = &mut self.bots.groups;
        let Some(id) = groups.selected.clone().filter(|_| groups.visible) else {
            return;
        };
        if groups.loading || self.bots.busy {
            groups.dirty = true;
            return;
        }
        groups.loading = true;
        groups.dirty = false;
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            let result = call(
                client,
                "bots.groups.read",
                json!({ "groupId": id, "optionalAdmin": true }),
            )
            .await;
            this.update(cx, |this, cx| {
                let groups = &mut this.bots.groups;
                groups.loading = false;
                if session.is_some()
                    && this.client.connected_session() == session
                    && groups.visible
                    && groups.selected.as_ref() == Some(&id)
                {
                    match result {
                        Ok(value) => match serde_json::from_value::<Detail>(value) {
                            Ok(detail) => groups.detail = Some(detail),
                            Err(_) => {
                                this.bots.error = Some(tr!("Could not read this Group.").into())
                            }
                        },
                        Err(error) => this.bots.error = Some(error.message),
                    }
                }
                if groups.dirty {
                    this.refresh_group(cx);
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn select_group(&mut self, id: String, window: &mut Window, cx: &mut Context<Self>) {
        self.dismiss_conversation_memory(cx);
        if self.bots.groups.selected.as_ref() == Some(&id) {
            return;
        }
        let groups = &mut self.bots.groups;
        if let Some(fields) = &groups.fields {
            if let Some(previous) = &groups.selected {
                groups
                    .unsent
                    .insert(previous.clone(), fields.post.read(cx).value().to_string());
            }
            let next = groups.unsent.remove(&id).unwrap_or_default();
            fields
                .post
                .update(cx, |state, cx| state.set_value(next, window, cx));
        }
        groups.selected = Some(id);
        groups.detail = None;
        groups.found = None;
        groups.reply = None;
        groups.note = None;
        self.refresh_group(cx);
        cx.notify();
    }

    fn edit_group(&mut self, old: Option<Group>, window: &mut Window, cx: &mut Context<Self>) {
        let Some(team) = self
            .bots
            .groups
            .roster
            .as_ref()
            .and_then(|r| r.teams.first())
        else {
            return;
        };
        let title = cx.new(|cx| {
            TextareaState::new(window, cx)
                .auto_grow(1, 2)
                .placeholder(tr!("Group name"))
                .default_value(old.as_ref().map(|g| g.title.clone()).unwrap_or_default())
        });
        let notice = cx.new(|cx| {
            TextareaState::new(window, cx)
                .auto_grow(2, 4)
                .placeholder(tr!("Shared instructions"))
                .default_value(
                    old.as_ref()
                        .and_then(|g| g.notice.clone())
                        .unwrap_or_default(),
                )
        });
        let work_folder = old.as_ref().and_then(|g| g.work_folder.clone());
        let auto_memory = old.as_ref().is_some_and(|g| g.auto_memory);
        crate::unsent::watch(&title, "a Group being edited", cx);
        title.update(cx, |field, cx| field.focus(window, cx));
        crate::web_panels::keyboard_to_app(window);
        self.bots.operation += 1;
        self.bots.groups.draft = Some(Draft {
            operation: format!("gpui-group-{}-{}", now_ms(), self.bots.operation),
            team_id: old
                .as_ref()
                .map(|g| g.team_id.clone())
                .unwrap_or_else(|| team.id.clone()),
            members: old
                .as_ref()
                .map(|g| g.member_ids.clone())
                .unwrap_or_default(),
            admin: old.as_ref().and_then(|g| g.admin_id.clone()),
            mode: old
                .as_ref()
                .map(|g| g.mode.clone())
                .unwrap_or_else(|| "admin".into()),
            ceiling: old
                .as_ref()
                .map(|g| g.ceiling.clone())
                .unwrap_or_else(|| "ask".into()),
            old,
            title,
            notice,
            work_folder,
            picking_folder: false,
            auto_memory,
        });
        cx.notify();
    }

    fn save_group(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(draft) = &self.bots.groups.draft else {
            return;
        };
        let mut changes = json!({
            "title": draft.title.read(cx).value().trim(), "memberIds": draft.members,
            "adminId": draft.admin, "mode": draft.mode, "ceiling": draft.ceiling,
        });
        if self.bots.groups.settings_available {
            changes["notice"] = json!(draft.notice.read(cx).value().trim());
            changes["workFolder"] = json!(draft.work_folder);
            changes["autoMemory"] = json!(draft.auto_memory);
        }
        if let Some(old) = &draft.old {
            self.group_action(
                "bots.groups.update",
                json!({ "groupId": old.id, "expectedRevision": old.revision, "changes": changes, "optionalAdmin": true }),
                window,
                cx,
            );
        } else {
            let mut params = changes;
            params["teamId"] = json!(draft.team_id);
            params["operationId"] = json!(draft.operation);
            self.group_action("bots.groups.create", params, window, cx);
        }
    }

    fn choose_group_draft_folder(&mut self, cx: &mut Context<Self>) {
        let Some(draft) = self.bots.groups.draft.as_mut() else {
            return;
        };
        if draft.picking_folder {
            return;
        }
        draft.picking_folder = true;
        let operation = draft.operation.clone();
        let paths = cx.prompt_for_paths(PathPromptOptions {
            files: false,
            directories: true,
            multiple: false,
            prompt: Some(tr!("Choose").into()),
        });
        cx.notify();
        cx.spawn(async move |this, cx| {
            let picked = paths
                .await
                .ok()
                .and_then(Result::ok)
                .flatten()
                .and_then(|paths| {
                    paths
                        .first()
                        .and_then(|path| path.to_str())
                        .map(str::to_owned)
                });
            this.update(cx, |this, cx| {
                if let Some(draft) = this
                    .bots
                    .groups
                    .draft
                    .as_mut()
                    .filter(|draft| draft.operation == operation)
                {
                    draft.picking_folder = false;
                    if let Some(picked) = picked {
                        draft.work_folder = Some(picked);
                    }
                    cx.notify();
                }
            })
            .ok();
        })
        .detach();
    }

    fn group_action(
        &mut self,
        method: &'static str,
        params: Value,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.bots.busy {
            return;
        }
        self.bots.busy = true;
        self.bots.error = None;
        let client = self.client.clone();
        cx.notify();
        cx.spawn_in(window, async move |this, cx| {
            let result = call(client, method, params).await;
            this.update_in(cx, |this, window, cx| {
                this.bots.busy = false;
                match result {
                    Ok(value) => {
                        if let Some(id) = value["group"]["id"].as_str() {
                            this.select_group(id.to_owned(), window, cx);
                        }
                        this.bots.groups.draft = None;
                        this.bots.groups.note = None;
                        this.load_group_roster(cx);
                    }
                    Err(error) => {
                        this.bots.error = Some(error.message);
                        this.refresh_group(cx);
                    }
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn review_group_note(
        &mut self,
        seq: u64,
        before: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let field = cx.new(|cx| {
            TextareaState::new(window, cx)
                .auto_grow(2, 5)
                .placeholder(tr!("Group note"))
                .default_value(before)
        });
        crate::unsent::watch(&field, "a Group note being reviewed", cx);
        field.update(cx, |state, cx| state.focus(window, cx));
        crate::web_panels::keyboard_to_app(window);
        self.bots.groups.note = Some((seq, field));
        cx.notify();
    }

    fn save_group_note(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(id) = self.bots.groups.selected.clone() else {
            return;
        };
        let Some((seq, field)) = &self.bots.groups.note else {
            return;
        };
        let text = field.read(cx).value().trim().to_owned();
        if text.is_empty() {
            return;
        }
        self.group_action("bots.groups.memory.approve", json!({
            "groupId": id, "seq": seq, "text": text, "operationId": format!("group-note-{id}-{seq}"),
        }), window, cx);
    }

    fn query_group(
        &mut self,
        method: &'static str,
        number: Option<u64>,
        before: Option<u64>,
        cx: &mut Context<Self>,
    ) {
        if self.bots.busy {
            return;
        }
        let groups = &self.bots.groups;
        let Some(id) = groups.selected.clone() else {
            return;
        };
        let mut params = json!({ "groupId": id });
        let mut search = None;
        if let Some(seq) = number {
            params["seq"] = json!(seq);
        } else if let Some(fields) = &groups.fields {
            let query = if before.is_some() {
                let Some(found) = &groups.found else {
                    return;
                };
                found.query.clone()
            } else {
                fields.search.read(cx).value().trim().to_owned()
            };
            if query.is_empty() {
                self.bots.groups.found = None;
                cx.notify();
                return;
            }
            params["query"] = json!(query);
            if let Some(before) = before {
                params["before"] = json!(before);
            }
            search = Some(query);
        }
        self.bots.busy = true;
        self.bots.error = None;
        cx.notify();
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            let result = call(client, method, params).await;
            this.update(cx, |this, cx| {
                this.bots.busy = false;
                if this.bots.groups.selected.as_ref() == Some(&id) {
                    match result {
                        Ok(value) => {
                            if let Some(seq) = number {
                                if let Some(text) = value["text"].as_str() {
                                    this.bots.groups.reply = Some((seq, text.to_owned()));
                                }
                            } else if let Some(query) = search {
                                match serde_json::from_value::<SearchPage>(value) {
                                    Ok(next) => {
                                        if let Some(found) = this
                                            .bots
                                            .groups
                                            .found
                                            .as_mut()
                                            .filter(|_| before.is_some())
                                        {
                                            found.page.events.extend(next.events);
                                            found.page.has_more = next.has_more;
                                        } else {
                                            this.bots.groups.found =
                                                Some(Search { query, page: next });
                                        }
                                    }
                                    Err(error) => this.bots.error = Some(error.to_string()),
                                }
                            }
                        }
                        Err(error) => this.bots.error = Some(error.message),
                    }
                }
                if this.bots.groups.dirty {
                    this.refresh_group(cx);
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn post_to_group(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.bots.busy {
            return;
        }
        let groups = &mut self.bots.groups;
        let Some(id) = groups.selected.clone() else {
            return;
        };
        let Some(field) = groups.fields.as_ref().map(|f| f.post.clone()) else {
            return;
        };
        let text = field.read(cx).value().trim().to_owned();
        if text.is_empty() {
            return;
        }
        self.bots.operation += 1;
        let operation = groups
            .pending_post
            .as_ref()
            .filter(|(group, body, _)| group == &id && body == &text)
            .map(|(_, _, operation)| operation.clone())
            .unwrap_or_else(|| format!("gpui-group-{}-{}", now_ms(), self.bots.operation));
        groups.pending_post = Some((id.clone(), text.clone(), operation.clone()));
        self.bots.busy = true;
        self.bots.error = None;
        let client = self.client.clone();
        cx.notify();
        cx.spawn_in(window, async move |this, cx| {
            let result = call(
                client,
                "bots.groups.post",
                json!({ "groupId": id, "text": text, "operationId": operation }),
            )
            .await;
            this.update_in(cx, |this, window, cx| {
                this.bots.busy = false;
                match result {
                    Ok(_) => {
                        this.bots.groups.pending_post = None;
                        if field.read(cx).value().trim() == text {
                            field.update(cx, |state, cx| state.set_value("", window, cx));
                        }
                    }
                    Err(error) => this.bots.error = Some(error.message),
                }
                this.refresh_group(cx);
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    pub(super) fn render_bot_groups(&self, cx: &mut Context<Self>) -> AnyElement {
        let groups = &self.bots.groups;
        let disabled = self.bots.busy || groups.draft.is_some() || groups.note.is_some();
        let mut tabs = h_flex().gap(px(6.)).flex_wrap().child(
            bot_button("bots-new-group", tr!("New group"), disabled)
                .primary()
                .on_click(cx.listener(|this, _, window, cx| this.edit_group(None, window, cx))),
        );
        if let Some(roster) = &groups.roster {
            for group in &roster.groups {
                let id = group.id.clone();
                let title = if group.archived_at.is_some() {
                    format!("{} · Archived", group.title)
                } else {
                    group.title.clone()
                };
                tabs = tabs.child(
                    bot_button(
                        SharedString::from(format!("bots-group-{id}")),
                        title,
                        disabled,
                    )
                    .when(groups.selected.as_ref() == Some(&id), |button| {
                        button.primary()
                    })
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.select_group(id.clone(), window, cx);
                    })),
                );
            }
        }
        let mut page = v_flex()
            .gap(px(14.))
            .max_w(px(760.))
            .children((!groups.direct).then_some(tabs));
        if let Some(draft) = &groups.draft {
            page = page.child(self.render_group_draft(draft, cx));
        } else if let Some((_, field)) = &groups.note {
            page = page
                .child(tr!("Review Group note"))
                .child(Textarea::new(field))
                .child(
                    h_flex()
                        .gap(px(6.))
                        .child(
                            bot_button("group-note-approve", tr!("Approve note"), self.bots.busy)
                                .primary()
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.save_group_note(window, cx)
                                })),
                        )
                        .child(
                            bot_button("group-note-discard", tr!("Discard draft"), self.bots.busy)
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.bots.groups.note = None;
                                    cx.notify();
                                })),
                        ),
                );
        } else if let Some(detail) = &groups.detail {
            page = page.child(self.render_group_detail(detail, cx));
        }
        page.into_any_element()
    }

    pub(super) fn render_direct_group(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        if !self.direct_group_is_open() || self.group_edit_in_progress() {
            return None;
        }
        let detail = self.bots.groups.detail.as_ref()?;
        let fields = self.bots.groups.fields.as_ref()?;
        Some(
            v_flex()
                .size_full()
                .children(self.bots.error.as_ref().map(|error| {
                    div()
                        .px(px(16.))
                        .text_color(cx.theme().danger)
                        .child(error.clone())
                }))
                .child(
                    div()
                        .id("group-conversation-scroll")
                        .flex_1()
                        .min_h_0()
                        .w_full()
                        .overflow_y_scroll()
                        .p(px(16.))
                        .child(self.render_group_detail(detail, cx)),
                )
                .children(detail.group.archived_at.is_none().then(|| {
                    h_flex()
                        .items_end()
                        .gap(px(6.))
                        .w_full()
                        .px(px(16.))
                        .py(px(10.))
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .child(self.group_post_field(fields)),
                        )
                        .child(self.group_post_button(cx).flex_none())
                }))
                .into_any_element(),
        )
    }

    fn group_post_field(&self, fields: &Fields) -> impl IntoElement {
        div()
            .id("group-message-field")
            .test_support()
            .aria_label(tr!("Group message"))
            .a11y_role(gpui_kit::Role::GenericContainer)
            .tip(tr!("Group message"))
            .child(Textarea::new(&fields.post))
    }

    fn group_post_button(&self, cx: &mut Context<Self>) -> Button {
        bot_button("group-post", tr!("Post to group"), self.bots.busy)
            .primary()
            .on_click(cx.listener(|this, _, window, cx| this.post_to_group(window, cx)))
    }

    fn render_group_draft(&self, draft: &Draft, cx: &mut Context<Self>) -> AnyElement {
        let busy = self.bots.busy;
        let settings_available = self.bots.groups.settings_available;
        let mut page = v_flex().gap(px(12.)).child(group_card(
            Some(tr!("Group name").into()),
            vec![div().child(Textarea::new(&draft.title)).into_any_element()],
            cx,
        ));
        if settings_available {
            page = page
                .child(group_card(
                    Some(tr!("Shared instructions").into()),
                    vec![div()
                        .id("group-shared-instructions")
                        .test_support()
                        .tip(tr!("Shared instructions"))
                        .aria_label(tr!("Shared instructions"))
                        .a11y_role(gpui_kit::Role::GenericContainer)
                        .child(Textarea::new(&draft.notice))
                        .into_any_element()],
                    cx,
                ))
                .child(group_card(
                    Some(tr!("Working folder").into()),
                    vec![h_flex()
                        .id("group-work-folder")
                        .gap(px(6.))
                        .flex_wrap()
                        .items_center()
                        .child(
                            div().min_w_0().flex_1().text_ellipsis().child(
                                draft
                                    .work_folder
                                    .clone()
                                    .unwrap_or_else(|| tr!("Use each Bot's folder").into()),
                            ),
                        )
                        .child(
                            bot_button(
                                "group-choose-folder",
                                tr!("Choose a folder"),
                                busy || draft.picking_folder,
                            )
                            .on_click(
                                cx.listener(|this, _, _, cx| this.choose_group_draft_folder(cx)),
                            ),
                        )
                        .when(draft.work_folder.is_some(), |row| {
                            row.child(
                                bot_button(
                                    "group-clear-folder",
                                    tr!("Use each Bot's folder"),
                                    busy || draft.picking_folder,
                                )
                                .on_click(cx.listener(
                                    |this, _, _, cx| {
                                        if let Some(draft) = &mut this.bots.groups.draft {
                                            draft.work_folder = None;
                                        }
                                        cx.notify();
                                    },
                                )),
                            )
                        })
                        .into_any_element()],
                    cx,
                ))
                .child(group_card(
                    None,
                    vec![bot_button(
                        "group-auto-memory",
                        if draft.auto_memory {
                            tr!("Automatic memory is on")
                        } else {
                            tr!("Automatic memory is off")
                        },
                        busy,
                    )
                    .when(draft.auto_memory, |button| button.primary())
                    .on_click(cx.listener(|this, _, _, cx| {
                        if let Some(draft) = &mut this.bots.groups.draft {
                            draft.auto_memory = !draft.auto_memory;
                        }
                        cx.notify();
                    }))
                    .into_any_element()],
                    cx,
                ));
        }
        if let Some(roster) = &self.bots.groups.roster {
            let mut members: Vec<AnyElement> = Vec::new();
            let mut teams = h_flex().gap(px(6.)).flex_wrap();
            for team in &roster.teams {
                let id = team.id.clone();
                teams = teams.child(
                    bot_button(
                        SharedString::from(format!("group-team-{id}")),
                        team.title.clone(),
                        busy || draft.old.is_some(),
                    )
                    .when(draft.team_id == id, |button| button.primary())
                    .on_click(cx.listener(move |this, _, _, cx| {
                        if let Some(draft) = &mut this.bots.groups.draft {
                            draft.team_id = id.clone();
                            draft.members.clear();
                            draft.admin = None;
                        }
                        cx.notify();
                    })),
                );
            }
            members.push(teams.into_any_element());
            if let Some(team) = roster.teams.iter().find(|team| team.id == draft.team_id) {
                for bot in self.bots.list.iter().filter(|bot| {
                    team.member_ids.contains(&bot.id)
                        && bot.privacy.is_none()
                        && bot.archived_at.is_none()
                }) {
                    members.push(self.render_group_member(draft, bot, cx));
                }
            }
            page = page.child(group_card(None, members, cx));
        }
        let mut choices_card: Vec<AnyElement> = Vec::new();
        for choices in [
            [
                ("admin", tr!("Notify only admin")),
                ("everyone", tr!("Notify everyone in order")),
            ]
            .as_slice(),
            [
                ("ask", tr!("Ask before edits")),
                ("auto", "Auto"),
                ("full", tr!("Full access")),
            ]
            .as_slice(),
        ] {
            let mut row = h_flex().gap(px(6.)).flex_wrap();
            for &(mode, name) in choices {
                row = row.child(
                    bot_button(
                        SharedString::from(format!("group-choice-{mode}")),
                        name,
                        busy,
                    )
                    .when(mode == draft.mode || mode == draft.ceiling, |button| {
                        button.primary()
                    })
                    .on_click(cx.listener(move |this, _, _, cx| {
                        if let Some(draft) = &mut this.bots.groups.draft {
                            if mode == "admin" || mode == "everyone" {
                                draft.mode = mode.into();
                            } else {
                                draft.ceiling = mode.into();
                            }
                        }
                        cx.notify();
                    })),
                );
            }
            choices_card.push(row.into_any_element());
        }
        page = page.child(group_card(None, choices_card, cx));
        let optional_admin = self.can_clear_group_admin(draft);
        page.when(optional_admin && draft.admin.is_none(), |page| {
            page.child(
                div()
                    .text_size(px(12.))
                    .text_color(style::secondary_text(cx))
                    .child(tr!("With no admin, members reply in order.")),
            )
        })
        .child(
            h_flex()
                .gap(px(6.))
                .child(
                    bot_button(
                        "group-save",
                        tr!("Save group"),
                        busy || draft.picking_folder
                            || draft.members.is_empty()
                            || (draft.admin.is_none() && !optional_admin),
                    )
                    .primary()
                    .on_click(cx.listener(|this, _, window, cx| this.save_group(window, cx))),
                )
                .child(
                    bot_button("group-cancel", tr!("Cancel"), busy).on_click(cx.listener(
                        |this, _, _, cx| {
                            this.bots.groups.draft = None;
                            cx.notify();
                        },
                    )),
                ),
        )
        .into_any_element()
    }

    fn can_clear_group_admin(&self, draft: &Draft) -> bool {
        draft.old.is_some()
            && self
                .bots
                .groups
                .roster
                .as_ref()
                .is_some_and(|roster| roster.can_clear_admin)
    }

    fn render_group_member(
        &self,
        draft: &Draft,
        bot: &Profile,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let id = bot.id.clone();
        let admin = id.clone();
        let present = draft.members.contains(&id);
        let is_admin = draft.admin.as_ref() == Some(&id);
        let busy = self.bots.busy;
        let optional_admin = self.can_clear_group_admin(draft);
        let avatar = marks::picture(
            &bot.pictures,
            &bot.avatar,
            bot.roster_mark.as_ref(),
            cx.theme().mode.is_dark(),
            24.,
        );
        let member_label = if present {
            threadbear_core::trf!("Remove {name}", name = bot.name)
        } else {
            threadbear_core::trf!("Add {name}", name = bot.name)
        };
        h_flex()
            .gap(px(10.))
            .items_center()
            .flex_wrap()
            .child(div().size(px(24.)).flex_none().children(avatar))
            .child(
                div()
                    .min_w_0()
                    .flex_1()
                    .text_ellipsis()
                    .child(bot.name.clone()),
            )
            .child(
                bot_button(
                    SharedString::from(format!("group-member-{id}")),
                    member_label,
                    busy || (!present && draft.members.len() == 12),
                )
                .when(present, |button| button.ghost())
                .on_click(cx.listener(move |this, _, _, cx| {
                    if let Some(draft) = &mut this.bots.groups.draft {
                        if present {
                            draft.members.retain(|member| member != &id);
                            if draft.admin.as_ref() == Some(&id) {
                                draft.admin = if optional_admin {
                                    None
                                } else {
                                    draft.members.first().cloned()
                                };
                            }
                        } else {
                            draft.members.push(id.clone());
                            if draft.admin.is_none() && !optional_admin {
                                draft.admin = Some(id.clone());
                            }
                        }
                    }
                    cx.notify();
                })),
            )
            .when(present, |row| {
                row.child(
                    bot_button(
                        SharedString::from(format!("group-admin-{admin}")),
                        if is_admin && optional_admin {
                            tr!("Clear admin")
                        } else if is_admin {
                            tr!("Admin")
                        } else {
                            tr!("Make admin")
                        },
                        busy || (is_admin && !optional_admin),
                    )
                    .ghost()
                    .on_click(cx.listener(move |this, _, _, cx| {
                        if let Some(draft) = &mut this.bots.groups.draft {
                            draft.admin = (!is_admin).then(|| admin.clone());
                        }
                        cx.notify();
                    })),
                )
            })
            .into_any_element()
    }

    fn render_group_detail(&self, detail: &Detail, cx: &mut Context<Self>) -> AnyElement {
        let group = &detail.group;
        let has_memory = group.archived_at.is_none()
            && self.bots.conversation_memory.group_available
            && self.can_open_conversation_memory(cx);
        let mut page = v_flex()
            .gap(px(14.))
            .child(self.render_group_header(detail, has_memory, cx));
        if let Some(round) = &detail.round {
            if !round.slots.is_empty() {
                page = page.child(self.render_group_round(round, cx));
            }
        }
        if !detail.tasks.is_empty() {
            page = page.child(self.render_group_tasks(detail, cx));
        }
        if let Some(fields) = &self.bots.groups.fields {
            let before = self
                .bots
                .groups
                .found
                .as_ref()
                .filter(|found| found.page.has_more)
                .and_then(|found| found.page.events.last().map(|row| row.seq));
            page = page.child(group_card(
                Some(tr!("Search Group history").into()),
                vec![h_flex()
                    .gap(px(6.))
                    .flex_wrap()
                    .child(
                        div()
                            .id("group-search-field")
                            .test_support()
                            .flex_1()
                            .min_w(px(220.))
                            .aria_label(tr!("Search Group history"))
                            .a11y_role(gpui_kit::Role::GenericContainer)
                            .tip(tr!("Search Group history"))
                            .child(Textarea::new(&fields.search)),
                    )
                    .child(
                        bot_button("group-find", tr!("Search history"), self.bots.busy).on_click(
                            cx.listener(|this, _, _, cx| {
                                this.query_group("bots.groups.find", None, None, cx)
                            }),
                        ),
                    )
                    .children(before.map(|before| {
                        bot_button("group-find-more", tr!("Older results"), self.bots.busy)
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.query_group("bots.groups.find", None, Some(before), cx)
                            }))
                    }))
                    .into_any_element()],
                cx,
            ));
        }
        page = page.child(self.render_group_rows(detail, cx));
        if let Some(fields) = &self.bots.groups.fields {
            if group.archived_at.is_none() && !self.direct_group_is_open() {
                page = page.child(group_card(
                    None,
                    vec![h_flex()
                        .gap(px(8.))
                        .items_end()
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .child(self.group_post_field(fields)),
                        )
                        .child(self.group_post_button(cx).flex_none())
                        .into_any_element()],
                    cx,
                ));
            }
        }
        page.into_any_element()
    }

    fn render_group_header(
        &self,
        detail: &Detail,
        has_memory: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let group = &detail.group;
        let busy = self.bots.busy;
        let update = has_memory
            .then(|| self.recent_memory_update(Some(&group.id), &group.member_ids))
            .flatten();
        let mut marks = h_flex().gap(px(2.)).flex_none();
        for member in group
            .member_ids
            .iter()
            .filter_map(|id| self.bots.list.iter().find(|bot| bot.id == *id))
            .take(4)
        {
            marks = marks.children(marks::picture(
                &member.pictures,
                &member.avatar,
                member.roster_mark.as_ref(),
                cx.theme().mode.is_dark(),
                22.,
            ));
        }
        let mut meta: Vec<String> = Vec::new();
        if detail.frozen {
            meta.push(tr!("Stopped").to_owned());
        }
        if detail.queued != 0 {
            meta.push(trf!("Queued messages: {count}", count = detail.queued));
        }
        if group.archived_at.is_some() {
            meta.push(tr!("Archived").to_owned());
        }
        let mut card = v_flex()
            .w_full()
            .rounded(px(10.))
            .border_1()
            .border_color(style::card_border(cx))
            .bg(style::card_background(cx))
            .p(px(12.))
            .gap(px(10.))
            .child(
                h_flex()
                    .gap(px(12.))
                    .items_center()
                    .flex_wrap()
                    .child(marks)
                    .child(
                        v_flex()
                            .min_w_0()
                            .flex_1()
                            .gap(px(2.))
                            .child(
                                div()
                                    .text_size(px(22.))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .child(group.title.clone()),
                            )
                            .when(!meta.is_empty(), |col| {
                                col.child(
                                    div()
                                        .text_size(px(12.))
                                        .text_color(style::secondary_text(cx))
                                        .child(meta.join(" · ")),
                                )
                            }),
                    )
                    .children(update.map(|target| {
                        bot_button("group-memory-updated", tr!("Memory updated"), busy).on_click(
                            cx.listener(move |this, _, window, cx| {
                                this.open_conversation_memory(target.clone(), window, cx);
                            }),
                        )
                    })),
            );
        if group.archived_at.is_none() {
            card = card
                .child(div().h(px(1.)).bg(style::hairline(cx)))
                .child(self.render_group_detail_actions(detail, has_memory, cx));
        }
        card.into_any_element()
    }

    fn render_group_round(&self, round: &Round, cx: &mut Context<Self>) -> AnyElement {
        let mut rows = Vec::new();
        for slot in &round.slots {
            let summary = slot.thread_id.as_ref().and_then(|id| self.threads.get(id));
            let (label, color) = self.group_slot_status(slot, summary.map(|v| &**v), cx);
            let mut row = h_flex()
                .gap(px(10.))
                .items_center()
                .flex_wrap()
                .child(
                    div()
                        .min_w_0()
                        .flex_1()
                        .text_ellipsis()
                        .font_weight(FontWeight::MEDIUM)
                        .child(slot.name.clone()),
                )
                .child(group_status_chip(label, color, cx));
            if let Some(id) = &slot.thread_id {
                let thread = id.clone();
                row = row.child(
                    bot_button(
                        SharedString::from(format!("group-call-{}", slot.call_id)),
                        tr!("Open thread"),
                        summary.is_none(),
                    )
                    .ghost()
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.open_thread_from_page(thread.clone(), window, cx)
                    })),
                );
            }
            rows.push(row.into_any_element());
        }
        group_card(None, rows, cx)
    }

    fn render_group_tasks(&self, detail: &Detail, cx: &mut Context<Self>) -> AnyElement {
        let mut rows = Vec::new();
        for task in &detail.tasks {
            let thread = task.thread_id.clone();
            let enabled = self.threads.contains_key(&thread);
            let (label, color) = self.group_task_status(&task.status, cx);
            rows.push(
                h_flex()
                    .gap(px(10.))
                    .items_center()
                    .flex_wrap()
                    .child(
                        div()
                            .min_w_0()
                            .flex_1()
                            .text_ellipsis()
                            .child(task.title.clone()),
                    )
                    .child(group_status_chip(label, color, cx))
                    .child(
                        bot_button(
                            SharedString::from(format!("group-task-{}", task.id)),
                            tr!("Open background task"),
                            !enabled,
                        )
                        .ghost()
                        .on_click(cx.listener(
                            move |this, _, window, cx| {
                                this.open_thread_from_page(thread.clone(), window, cx)
                            },
                        )),
                    )
                    .into_any_element(),
            );
        }
        group_card(Some(tr!("Background tasks").into()), rows, cx)
    }

    fn group_slot_status(
        &self,
        slot: &Slot,
        summary: Option<&ThreadSummary>,
        cx: &App,
    ) -> (SharedString, Hsla) {
        let (label, color) = match slot.status.as_str() {
            "speaking" if summary.is_some_and(|t| t.needs_you) => {
                (tr!("Waiting for you"), style::needs_you(cx))
            }
            "speaking" => (tr!("Working"), style::status_progress(cx)),
            "waiting" => (tr!("Queued"), style::faint_text(cx)),
            "done" => (tr!("Finished"), style::tick_green(cx)),
            "failed" => (tr!("Failed"), style::status_failed(cx)),
            _ => (tr!("Stopped"), style::faint_text(cx)),
        };
        (SharedString::from(label), color)
    }

    fn group_task_status(&self, status: &str, cx: &App) -> (SharedString, Hsla) {
        let (label, color) = match status {
            "reserved" | "queued" => (tr!("Queued"), style::faint_text(cx)),
            "running" | "waiting_work" => (tr!("Working"), style::status_progress(cx)),
            "completed" => (tr!("Finished"), style::tick_green(cx)),
            "failed" => (tr!("Failed"), style::status_failed(cx)),
            _ => (tr!("Stopped"), style::faint_text(cx)),
        };
        (SharedString::from(label), color)
    }

    fn render_group_detail_actions(
        &self,
        detail: &Detail,
        has_memory: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let group = &detail.group;
        let busy = self.bots.busy;
        let previous = group.clone();
        let original = self.uses_original_group_settings(cx);
        let details_group = group.id.clone();
        let task_group = group.id.clone();
        let pause = if detail.frozen {
            "bots.groups.resume"
        } else {
            "bots.groups.stop"
        };
        let params = json!({ "groupId": group.id, "optionalAdmin": true });
        let memory_group = group.id.clone();
        let scheduled = json!({"kind": "group", "groupId": group.id });
        let schedule_title = group.title.clone();
        let schedule_group = group.id.clone();
        let schedule_action = if self.can_open_conversation_schedules(cx) {
            tr!("Scheduled tasks")
        } else {
            tr!("Schedule a Group post")
        };
        let archive = json!({ "groupId": group.id, "expectedRevision": group.revision, "optionalAdmin": true });

        let mut primary = h_flex().gap(px(6.)).flex_wrap().child(
            bot_button("group-settings", tr!("Group settings"), busy)
                .ghost()
                .on_click(cx.listener(move |this, _, window, cx| {
                    if original {
                        this.open_original_group(previous.id.clone(), false, cx);
                    } else {
                        this.edit_group(Some(previous.clone()), window, cx);
                    }
                })),
        );
        if has_memory && self.can_open_conversation_tasks(cx) {
            primary = primary.child(
                bot_button("group-background-tasks", tr!("Background tasks"), busy)
                    .ghost()
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.open_conversation_tasks(
                            conversation_memory::Target::Group(task_group.clone()),
                            window,
                            cx,
                        );
                    })),
            );
        }
        if has_memory {
            primary = primary.child(
                bot_button("group-open-memory", tr!("Memory"), busy)
                    .ghost()
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.open_conversation_memory(
                            super::conversation_memory::Target::Group(memory_group.clone()),
                            window,
                            cx,
                        );
                    })),
            );
        }
        if self.bots.schedules_available {
            primary = primary.child(
                bot_button("group-schedule", schedule_action, busy)
                    .ghost()
                    .on_click(cx.listener(move |this, _, window, cx| {
                        if this.can_open_conversation_schedules(cx) {
                            this.open_conversation_schedules(
                                conversation_memory::Target::Group(schedule_group.clone()),
                                window,
                                cx,
                            );
                        } else {
                            this.edit_bot_schedule(
                                scheduled.clone(),
                                schedule_title.clone(),
                                None,
                                window,
                                cx,
                            );
                        }
                    })),
            );
        }
        primary = primary.child(
            bot_button(
                "group-stop-resume",
                if detail.frozen {
                    tr!("Resume")
                } else {
                    tr!("Stop work")
                },
                busy,
            )
            .ghost()
            .on_click(cx.listener(move |this, _, window, cx| {
                this.group_action(pause, params.clone(), window, cx)
            })),
        );

        let mut management = h_flex().gap(px(6.)).flex_wrap();
        if original {
            management = management.child(
                bot_button("group-details", tr!("Group details"), busy)
                    .ghost()
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.open_original_group(details_group.clone(), true, cx)
                    })),
            );
        } else {
            management = management.child(
                bot_button("group-archive", tr!("Archive group"), busy)
                    .ghost()
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.group_action("bots.groups.archive", archive.clone(), window, cx)
                    })),
            );
        }

        v_flex()
            .gap(px(6.))
            .child(primary)
            .child(management)
            .into_any_element()
    }

    fn render_group_rows(&self, detail: &Detail, cx: &mut Context<Self>) -> AnyElement {
        let group = &detail.group;
        let busy = self.bots.busy;
        let mut page = v_flex().gap(px(8.));
        let search = self.bots.groups.found.as_ref();
        let rows = search.map_or(&detail.events, |found| &found.page.events);
        for row in rows {
            if let Some(text) = &row.text {
                let author = row
                    .author_name
                    .as_deref()
                    .or_else(|| {
                        let id = row.member_id.as_deref()?;
                        self.bots
                            .list
                            .iter()
                            .find(|bot| bot.id == id)
                            .map(|bot| bot.name.as_str())
                    })
                    .unwrap_or(if row.kind == "post" {
                        tr!("You")
                    } else {
                        tr!("Group")
                    });
                let seq = row.seq;
                let expanded = self
                    .bots
                    .groups
                    .reply
                    .as_ref()
                    .filter(|(opened, _)| *opened == seq);
                let shown = expanded.map_or(text, |(_, full)| full);
                let note: String = text.chars().take(250).collect();
                let reply = row.result.is_some();
                page = page.child(
                    v_flex()
                        .gap(px(4.))
                        .rounded(px(10.))
                        .border_1()
                        .border_color(style::card_border(cx))
                        .bg(style::card_background(cx))
                        .p(px(10.))
                        .child(
                            h_flex()
                                .gap(px(8.))
                                .items_center()
                                .flex_wrap()
                                .child(
                                    div()
                                        .min_w_0()
                                        .text_size(px(13.))
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .child(author.to_owned()),
                                )
                                .when(row.kind == "say", |line| {
                                    line.child(
                                        div()
                                            .text_size(px(12.))
                                            .text_color(style::secondary_text(cx))
                                            .child(tr!("Working update")),
                                    )
                                })
                                .child(div().flex_1())
                                .when(reply && expanded.is_none(), |line| {
                                    line.child(
                                        bot_button(
                                            SharedString::from(format!("group-result-{seq}")),
                                            tr!("Open full result"),
                                            busy,
                                        )
                                        .ghost()
                                        .on_click(
                                            cx.listener(move |this, _, _, cx| {
                                                this.query_group(
                                                    "bots.groups.result",
                                                    Some(seq),
                                                    None,
                                                    cx,
                                                )
                                            }),
                                        ),
                                    )
                                })
                                .when(reply && group.archived_at.is_none(), |line| {
                                    line.child(
                                        bot_button(
                                            SharedString::from(format!("group-note-{seq}")),
                                            tr!("Review as note"),
                                            busy,
                                        )
                                        .ghost()
                                        .on_click(
                                            cx.listener(move |this, _, window, cx| {
                                                this.review_group_note(
                                                    seq,
                                                    note.clone(),
                                                    window,
                                                    cx,
                                                )
                                            }),
                                        ),
                                    )
                                }),
                        )
                        .child(
                            div()
                                .id(SharedString::from(format!("group-event-{seq}")))
                                .test_support()
                                .a11y_role(gpui_kit::Role::GenericContainer)
                                .aria_label(shown.clone())
                                .child(shown.clone()),
                        ),
                );
            }
        }
        page.into_any_element()
    }
}

fn group_card(title: Option<SharedString>, rows: Vec<AnyElement>, cx: &App) -> AnyElement {
    let card = v_flex()
        .w_full()
        .rounded(px(10.))
        .border_1()
        .border_color(style::card_border(cx))
        .bg(style::card_background(cx))
        .p(px(12.))
        .gap(px(8.))
        .children(rows);
    match title {
        Some(title) => v_flex()
            .gap(px(6.))
            .child(
                div()
                    .text_size(px(13.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(title),
            )
            .child(card)
            .into_any_element(),
        None => card.into_any_element(),
    }
}

fn group_status_chip(label: SharedString, color: Hsla, cx: &App) -> AnyElement {
    h_flex()
        .flex_none()
        .gap(px(6.))
        .px(px(8.))
        .py(px(2.))
        .rounded_full()
        .bg(style::chip_fill(cx))
        .child(div().size(px(6.)).rounded_full().bg(color))
        .child(
            div()
                .text_size(px(12.))
                .text_color(style::secondary_text(cx))
                .child(label),
        )
        .into_any_element()
}

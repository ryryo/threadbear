use super::*;
use gpui_kit::component::input::{Input, InputEvent, InputState};
use std::cmp::Reverse;
use std::time::{Duration, Instant};

const GROUP_MEMORY_NOTICE_TIME: Duration = Duration::from_millis(3_200);

#[derive(Clone, Copy, PartialEq, Eq)]
struct GroupMemoryNotice {
    session: u64,
    expires_at: Instant,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Group {
    id: String,
    title: String,
    team_id: String,
    revision: u64,
    member_ids: Vec<String>,
    admin_id: Option<String>,
    mode: String,
    ceiling: String,
    archived_at: Option<String>,
    activity_at_ms: Option<i64>,
    #[serde(default)]
    pinned: bool,
    #[serde(default)]
    hidden: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Team {
    id: String,
    title: String,
    member_ids: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Roster {
    groups: Vec<Group>,
    teams: Vec<Team>,
    #[serde(default)]
    can_clear_admin: bool,
}

impl Roster {
    fn listed_groups(&self, selected: Option<&str>, query: Option<&str>) -> Vec<&Group> {
        let mut listed: Vec<_> = self
            .groups
            .iter()
            .filter(|group| match query {
                Some(query) => query.is_empty() || group.title.to_lowercase().contains(query),
                None => !group.hidden || selected == Some(group.id.as_str()),
            })
            .collect();
        // Name search still ranks by Pin and input order only. The sidebar mirrors
        // DS-Bot sidebar.js:594–607, using only activity verified by the Runner.
        // Stable sorting preserves the input order for ties and absent timestamps.
        listed.sort_by_key(|group| {
            let activity = if query.is_none() {
                group.activity_at_ms
            } else {
                None
            };
            (!group.pinned, Reverse(activity))
        });
        listed
    }

    fn selection(&self, selected: Option<&str>) -> Option<String> {
        // Keep an explicitly opened Group even if it is hidden or archived.
        if let Some(id) = selected.filter(|id| self.groups.iter().any(|group| group.id == *id)) {
            return Some(id.to_owned());
        }
        self.listed_groups(None, None)
            .first()
            .map(|group| group.id.clone())
    }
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
    team_id: String,
    members: Vec<String>,
    admin: Option<String>,
    mode: String,
    ceiling: String,
}

#[derive(Clone, PartialEq, Eq)]
struct GroupFolderTarget {
    group: String,
    editor: String,
    page: u64,
    session: u64,
}

impl GroupFolderTarget {
    fn is_current(&self, group: &str, editor: &str, page: u64, session: Option<u64>) -> bool {
        self.group == group
            && self.editor == editor
            && self.page == page
            && Some(self.session) == session
    }
}

#[derive(Debug, PartialEq, Eq)]
enum FolderPickError {
    Selection,
    Encoding,
}

fn picked_group_folder(
    paths: Option<Vec<std::path::PathBuf>>,
) -> Result<Option<String>, FolderPickError> {
    let Some(paths) = paths else { return Ok(None) };
    let [path] = paths.as_slice() else {
        return Err(FolderPickError::Selection);
    };
    path.to_str()
        .map(|path| Some(path.to_owned()))
        .ok_or(FolderPickError::Encoding)
}

#[derive(Deserialize)]
struct GroupFolderSnapshot {
    revision: u64,
    // The field is required even when the folder has explicitly been cleared.
    #[serde(deserialize_with = "Deserialize::deserialize")]
    folder: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum GroupFolderReceiptStatus {
    Saved,
    Conflict,
}

#[derive(Deserialize)]
struct GroupFolderReceipt {
    status: GroupFolderReceiptStatus,
    #[serde(flatten)]
    snapshot: GroupFolderSnapshot,
}

#[derive(Clone)]
struct GroupFolderWrite {
    operation_id: String,
    expected_revision: u64,
    folder: Option<String>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum GroupFolderPending {
    Read,
    Choose,
    Write,
}

#[derive(Clone, Copy)]
enum GroupFolderAction {
    Save,
    Clear,
    Retry,
}

struct GroupFolderSettings {
    target: GroupFolderTarget,
    supported: bool,
    pending: Option<GroupFolderPending>,
    saved: Option<GroupFolderSnapshot>,
    chosen: Option<String>,
    retry: Option<GroupFolderWrite>,
    error: Option<String>,
}

const GROUP_FOLDER_RPC: &str = "bots.groups.workFolder";

// Do not hand a picker result to a replacement connection via restart-order RPCs.
async fn call_group_folder(
    client: std::sync::Arc<crate::Client>,
    session: u64,
    method: &'static str,
    params: Value,
) -> Result<Value, crate::RpcError> {
    let disconnected = || crate::RpcError {
        code: threadbear_client::runner::NOT_CONNECTED,
        message: tr!("Not connected to the runner.").into(),
        data: None,
    };
    crate::RT
        .spawn(async move {
            if client.connected_session() != Some(session) {
                return Err(disconnected());
            }
            client.call(method, params).await
        })
        .await
        .unwrap_or_else(|_| Err(disconnected()))
}

struct Fields {
    post: Entity<TextareaState>,
    search: Entity<TextareaState>,
}

struct GroupLookup {
    input: Entity<InputState>,
    _changes: Subscription,
}

#[derive(Debug, PartialEq, Eq)]
enum GroupResultView {
    Preview,
    Loading,
    Unavailable,
    Expanded,
}

#[derive(Default)]
struct GroupResults {
    request: u64,
    pending: Option<(u64, u64)>, // request, event sequence
    expanded: Option<(u64, String)>,
    unavailable: std::collections::HashSet<u64>,
}

impl GroupResults {
    fn clear_selection(&mut self) {
        // Keep the request counter: the same Group and sequence can be selected again.
        self.pending = None;
        self.expanded = None;
        self.unavailable.clear();
    }

    fn start(&mut self, seq: u64) -> Option<u64> {
        if self.pending.is_some() || self.expanded.as_ref().is_some_and(|(row, _)| *row == seq) {
            return None;
        }
        self.request += 1;
        self.pending = Some((self.request, seq));
        self.unavailable.remove(&seq);
        Some(self.request)
    }

    fn finish(&mut self, request: u64, response: Option<&Value>) {
        let Some((active, seq)) = self.pending else {
            return;
        };
        if active != request {
            return;
        }
        self.pending = None;
        // whole:false carries only a fallback preview, not a new rendering of the row.
        if let Some(full) = response
            .filter(|value| value["whole"].as_bool() == Some(true))
            .and_then(|value| value["text"].as_str())
        {
            self.expanded = Some((seq, full.to_owned()));
        } else {
            self.unavailable.insert(seq);
        }
    }

    fn display<'a>(&'a self, seq: u64, preview: &'a str) -> (&'a str, GroupResultView) {
        if let Some((_, full)) = self.expanded.as_ref().filter(|(row, _)| *row == seq) {
            (full, GroupResultView::Expanded)
        } else if self.pending.is_some_and(|(_, row)| row == seq) {
            (preview, GroupResultView::Loading)
        } else if self.unavailable.contains(&seq) {
            (preview, GroupResultView::Unavailable)
        } else {
            (preview, GroupResultView::Preview)
        }
    }
}

#[derive(Default)]
struct RosterRead {
    loading: bool,
    queued: bool,
}

impl RosterRead {
    fn start(&mut self) -> bool {
        if self.loading {
            self.queued = true;
            return false;
        }
        self.loading = true;
        true
    }

    fn finish(&mut self) -> bool {
        self.loading = false;
        // A saved post or a notice during this read needs a newer snapshot.
        !std::mem::take(&mut self.queued)
    }
}

#[derive(Default)]
pub(super) struct GroupsState {
    pub(super) available: bool,
    pub(super) visible: bool,
    roster: Option<Roster>,
    roster_read: RosterRead,
    selected: Option<String>,
    detail: Option<Detail>,
    fields: Option<Fields>,
    lookup: Option<GroupLookup>,
    draft: Option<Draft>,
    original_folder: Option<GroupFolderSettings>,
    note: Option<(u64, Entity<TextareaState>)>,
    found: Option<Search>,
    results: GroupResults,
    memory_view_revision: u64,
    memory_notices: std::collections::HashMap<String, GroupMemoryNotice>,
    pending_post: Option<(String, String, String)>,
    pending_reveal: Option<(String, u64, String)>,
    unsent: std::collections::HashMap<String, String>,
    loading: bool,
    dirty: bool,
}

impl GroupsState {
    fn set_selection(&mut self, id: Option<String>) {
        if self.selected != id {
            self.selected = id;
            self.detail = None;
            self.found = None;
            self.results.clear_selection();
            self.invalidate_group_memory_view();
            self.note = None;
            self.original_folder = None;
        }
    }

    fn invalidate_group_memory_view(&mut self) {
        self.memory_view_revision = self.memory_view_revision.wrapping_add(1);
    }
}

impl Threadbear {
    pub(super) fn original_group_memory_selected(&self, id: &str) -> bool {
        let groups = &self.bots.groups;
        groups.visible
            && groups.available
            && groups.draft.is_none()
            && groups.selected.as_deref() == Some(id)
            && groups
                .detail
                .as_ref()
                .is_some_and(|detail| detail.group.id == id && detail.group.archived_at.is_none())
    }

    pub(super) fn original_group_memory_view(&self, id: &str) -> Option<u64> {
        (self.home_page() == Some(SidebarMode::Bots)
            && self.open_project().is_none()
            && self.bots.profile_panel.group_memory_available
            && self.original_group_memory_selected(id))
        .then_some(self.bots.groups.memory_view_revision)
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
        self.unfold_threads(cx);
        self.set_mode(SidebarMode::Bots, cx);
        self.select_group(id, window, cx);
        self.open_bot_groups(window, cx);
    }

    pub(super) fn open_bot_groups(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.bots.profile_panel.group_settings().is_some()
            || self.bots.profile_panel.group_memory().is_some()
        {
            self.dismiss_bot_profile(false, cx);
        }
        self.bots.workspace_move.visible = false;
        self.bots.show_teams = false;
        self.bots.show_schedules = false;
        if !self.bots.groups.visible {
            self.bots.groups.invalidate_group_memory_view();
        }
        self.bots.groups.visible = true;
        self.bots.groups.lookup = None;
        self.bots.error = None;
        if self.bots.groups.fields.is_none() {
            let post = cx.new(|cx| {
                TextareaState::new(window, cx)
                    .auto_grow(2, 8)
                    .placeholder("Message the Group")
            });
            let search = cx.new(|cx| {
                TextareaState::new(window, cx)
                    .auto_grow(1, 2)
                    .placeholder("Search Group history")
            });
            crate::unsent::watch(&post, "a Group message being written", cx);
            self.bots.groups.fields = Some(Fields { post, search });
        }
        self.load_group_roster(cx);
    }

    pub(crate) fn note_group_activity(&mut self, cx: &mut Context<Self>) {
        if self.bots.groups.visible && self.home_page() == Some(SidebarMode::Bots) {
            self.load_group_roster(cx);
        }
    }

    pub(crate) fn note_group_memory_updated(&mut self, params: &Value, cx: &mut Context<Self>) {
        let Some(id) = params["groupId"].as_str() else {
            return;
        };
        if !params["changed"]
            .as_u64()
            .is_some_and(|changed| changed > 0)
        {
            return;
        }
        let Some(session) = self.client.connected_session() else {
            return;
        };
        let notice = GroupMemoryNotice {
            session,
            expires_at: Instant::now() + GROUP_MEMORY_NOTICE_TIME,
        };
        let id = id.to_owned();
        self.bots.groups.memory_notices.insert(id.clone(), notice);
        cx.notify();
        let expiry = cx.background_executor().timer(GROUP_MEMORY_NOTICE_TIME);
        cx.spawn(async move |this, cx| {
            expiry.await;
            this.update(cx, |this, cx| {
                if this.bots.groups.memory_notices.get(&id) == Some(&notice) {
                    this.bots.groups.memory_notices.remove(&id);
                    cx.notify();
                }
            })
            .ok();
        })
        .detach();
    }

    fn group_memory_notice(&self, id: &str) -> Option<GroupMemoryNotice> {
        self.original_group_memory_view(id)?;
        self.bots
            .groups
            .memory_notices
            .get(id)
            .copied()
            .filter(|notice| {
                Some(notice.session) == self.client.connected_session()
                    && Instant::now() < notice.expires_at
            })
    }

    pub(super) fn load_group_roster(&mut self, cx: &mut Context<Self>) {
        // Only explicit loads and bots.groups.activity reach this read. Member
        // thread updates still refresh details, not roster order.
        if !self.bots.groups.roster_read.start() {
            return;
        }
        let session = self.client.connected_session();
        cx.notify();
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            let result = call(
                client,
                "bots.groups.list",
                json!({ "optionalAdmin": true, "activity": true }),
            )
            .await;
            this.update(cx, |this, cx| {
                let current = this.bots.groups.roster_read.finish();
                if !this.bots.groups.visible {
                    return;
                }
                let connected = this.client.connected_session();
                if !current || session != connected {
                    if session == connected || connected.is_some() {
                        this.load_group_roster(cx);
                    }
                    cx.notify();
                    return;
                }
                match result {
                    Ok(value) => match serde_json::from_value::<Roster>(value) {
                        Ok(roster) => {
                            let groups = &mut this.bots.groups;
                            groups.set_selection(roster.selection(groups.selected.as_deref()));
                            groups.roster = Some(roster);
                            this.refresh_group(cx);
                        }
                        Err(_) => this.bots.error = Some("Could not read the Groups.".into()),
                    },
                    Err(error) => this.bots.error = Some(error.message),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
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

    fn refresh_group(&mut self, cx: &mut Context<Self>) {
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
                if groups.selected.as_ref() == Some(&id) {
                    match result {
                        Ok(value) => match serde_json::from_value::<Detail>(value) {
                            Ok(detail) => groups.detail = Some(detail),
                            Err(_) => this.bots.error = Some("Could not read this Group.".into()),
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
        if self.bots.groups.selected.as_ref() != Some(&id)
            && (self.bots.profile_panel.group_settings().is_some()
                || self.bots.profile_panel.group_memory().is_some())
        {
            self.dismiss_bot_profile(false, cx);
        }
        let groups = &mut self.bots.groups;
        if groups.lookup.take().is_some() {
            cx.notify();
        }
        if groups.selected.as_ref() == Some(&id) {
            return;
        }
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
        groups.set_selection(Some(id));
        self.refresh_group(cx);
        cx.notify();
    }

    fn select_group_row(&mut self, group: Group, window: &mut Window, cx: &mut Context<Self>) {
        if self.bots.groups.lookup.is_none()
            || !group.hidden
            || group.archived_at.is_some()
            || !self.bots.profile_panel.group_settings_available
        {
            self.select_group(group.id, window, cx);
            return;
        }
        if self.bots.busy {
            return;
        }
        let Some(session) = self.client.connected_session() else {
            return;
        };
        let revision = self.bots.view_revision;
        let operation = self
            .bots
            .groups
            .pending_reveal
            .as_ref()
            .filter(|(id, saved, _)| id == &group.id && *saved == group.revision)
            .map(|(_, _, operation)| operation.clone())
            .unwrap_or_else(|| {
                self.bots.operation += 1;
                format!("gpui-reveal-{}-{}", now_ms(), self.bots.operation)
            });
        self.bots.groups.pending_reveal =
            Some((group.id.clone(), group.revision, operation.clone()));
        self.bots.busy = true;
        self.bots.error = None;
        let client = self.client.clone();
        cx.notify();
        cx.spawn_in(window, async move |this, cx| {
            let result = call(
                client,
                "bots.groups.reveal",
                json!({ "groupId": group.id,
                "expectedRevision": group.revision, "operationId": operation }),
            )
            .await;
            this.update_in(cx, |this, window, cx| {
                this.bots.busy = false;
                if this.bots.view_revision != revision
                    || this.client.connected_session() != Some(session)
                    || this.home_page() != Some(SidebarMode::Bots)
                    || !this.bots.groups.visible
                    || this.bots.groups.lookup.is_none()
                {
                    cx.notify();
                    return;
                }
                match result {
                    Ok(value) => {
                        this.bots.groups.pending_reveal = None;
                        if value["hidden"].as_bool() == Some(false) {
                            this.select_group(group.id, window, cx);
                        } else {
                            this.bots.error =
                                Some(tr!("The Group changed. Search for it again.").into());
                        }
                        this.load_group_roster(cx);
                    }
                    Err(error) => this.bots.error = Some(error.message),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn toggle_group_lookup(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.bots.groups.lookup.take().is_none() {
            let input =
                cx.new(|cx| InputState::new(window, cx).placeholder("Search by Group name"));
            let changes = cx.subscribe(&input, |_, _, event: &InputEvent, cx| {
                if matches!(event, InputEvent::Change) {
                    cx.notify();
                }
            });
            input.update(cx, |state, cx| state.focus(window, cx));
            crate::web_panels::keyboard_to_app(window);
            self.bots.groups.lookup = Some(GroupLookup {
                input,
                _changes: changes,
            });
        }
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
                .placeholder("Group name")
                .default_value(old.as_ref().map(|g| g.title.clone()).unwrap_or_default())
        });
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
        });
        cx.notify();
    }

    fn group_folder_editor(&self) -> Option<(&str, &str)> {
        let (group, lease) = self.bots.profile_panel.group_settings_editor()?;
        self.original_group_memory_selected(group)
            .then_some((group, lease))
    }

    fn group_folder_settings(&self) -> Option<&GroupFolderSettings> {
        let (group, editor) = self.group_folder_editor()?;
        let folder = self.bots.groups.original_folder.as_ref()?;
        folder
            .target
            .is_current(
                group,
                editor,
                self.bots.view_revision,
                self.client.connected_session(),
            )
            .then_some(folder)
    }

    fn group_folder_settings_mut(
        &mut self,
        target: &GroupFolderTarget,
    ) -> Option<&mut GroupFolderSettings> {
        if &self.group_folder_settings()?.target != target {
            return None;
        }
        self.bots.groups.original_folder.as_mut()
    }

    pub(super) fn read_group_folder(&mut self, cx: &mut Context<Self>) {
        let Some((group, editor)) = self.group_folder_editor() else {
            return;
        };
        let Some(session) = self.client.connected_session() else {
            return;
        };
        let target = GroupFolderTarget {
            group: group.into(),
            editor: editor.into(),
            page: self.bots.view_revision,
            session,
        };
        let slot = &mut self.bots.groups.original_folder;
        if let Some(settings) = slot.as_mut().filter(|settings| settings.target == target) {
            if settings.pending.is_some() || settings.saved.is_some() {
                return;
            }
            settings.pending = Some(GroupFolderPending::Read);
            settings.error = None;
        } else {
            *slot = Some(GroupFolderSettings {
                target: target.clone(),
                supported: false,
                pending: Some(GroupFolderPending::Read),
                saved: None,
                chosen: None,
                retry: None,
                error: None,
            });
        }
        let client = self.client.clone();
        cx.notify();
        cx.spawn(async move |this, cx| {
            // Discover on entering native settings, scoped to this exact local connection.
            let supported = call_group_folder(client.clone(), session, "bots.status", json!({}))
                .await
                .is_ok_and(|status| status["groupFolderNative"].as_bool() == Some(true));
            let can_read = this
                .update(cx, |this, cx| {
                    let Some(settings) = this.group_folder_settings_mut(&target) else {
                        return false;
                    };
                    settings.supported = supported;
                    if !supported {
                        settings.pending = None;
                    }
                    cx.notify();
                    supported
                })
                .unwrap_or(false);
            if !can_read {
                return;
            }
            let result = call_group_folder(
                client,
                session,
                GROUP_FOLDER_RPC,
                json!({ "action": "read", "groupId": target.group, "editor": target.editor }),
            )
            .await;
            this.update(cx, |this, cx| {
                let Some(settings) = this.group_folder_settings_mut(&target) else {
                    return;
                };
                settings.pending = None;
                settings.saved = result
                    .ok()
                    .and_then(|value| serde_json::from_value(value).ok());
                if settings.saved.is_none() {
                    settings.error = Some(tr!("Could not read the Group work folder.").into());
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    pub(super) fn dismiss_original_group_folder(&mut self) {
        self.bots.groups.original_folder = None;
    }

    pub(super) fn render_original_group_folder(
        &self,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let settings = self
            .group_folder_settings()
            .filter(|settings| settings.supported)?;
        Some(self.render_group_folder(settings, cx))
    }

    fn choose_group_folder(
        &mut self,
        target: &GroupFolderTarget,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.bots.busy {
            return;
        }
        let Some(settings) = self.group_folder_settings_mut(target) else {
            return;
        };
        if !settings.supported
            || settings.pending.is_some()
            || settings.saved.is_none()
            || settings.retry.is_some()
        {
            return;
        }
        settings.pending = Some(GroupFolderPending::Choose);
        settings.error = None;
        let target = target.clone();
        let paths = cx.prompt_for_paths(PathPromptOptions {
            files: false,
            directories: true,
            multiple: false,
            prompt: Some(tr!("Choose").into()),
        });
        cx.notify();
        cx.spawn_in(window, async move |this, cx| {
            let picked = match paths.await {
                Ok(Ok(paths)) => picked_group_folder(paths),
                _ => Err(FolderPickError::Selection),
            };
            this.update(cx, |this, cx| {
                let Some(settings) = this.group_folder_settings_mut(&target) else {
                    return;
                };
                settings.pending = None;
                match picked {
                    Ok(Some(path)) => settings.chosen = Some(path),
                    Ok(None) => {}
                    Err(FolderPickError::Selection) => {
                        settings.error = Some(tr!("Could not choose the Group work folder.").into())
                    }
                    Err(FolderPickError::Encoding) => {
                        settings.error = Some(
                            tr!("Choose a folder with a path that can be represented as UTF-8.")
                                .into(),
                        )
                    }
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn write_group_folder(
        &mut self,
        target: &GroupFolderTarget,
        action: GroupFolderAction,
        cx: &mut Context<Self>,
    ) {
        if self.bots.busy {
            return;
        }
        let Some(settings) = self.group_folder_settings().filter(|settings| {
            &settings.target == target && settings.supported && settings.pending.is_none()
        }) else {
            return;
        };
        let write = match action {
            GroupFolderAction::Retry => {
                let Some(retry) = settings.retry.clone() else {
                    return;
                };
                retry
            }
            GroupFolderAction::Save | GroupFolderAction::Clear => {
                let Some(saved) = settings.saved.as_ref().filter(|_| settings.retry.is_none())
                else {
                    return;
                };
                let folder = match action {
                    GroupFolderAction::Save if settings.chosen.is_some() => settings.chosen.clone(),
                    GroupFolderAction::Clear if saved.folder.is_some() => None,
                    _ => return,
                };
                let expected_revision = saved.revision;
                self.bots.operation += 1;
                GroupFolderWrite {
                    operation_id: format!("gpui-group-folder-{}-{}", now_ms(), self.bots.operation),
                    expected_revision,
                    folder,
                }
            }
        };
        let Some(settings) = self.group_folder_settings_mut(target) else {
            return;
        };
        settings.retry = Some(write.clone());
        settings.pending = Some(GroupFolderPending::Write);
        settings.error = None;
        let target = target.clone();
        let client = self.client.clone();
        cx.notify();
        cx.spawn(async move |this, cx| {
            // A queued callback may outlive the settings view even before the RPC runs.
            if !this
                .update(cx, |this, _| {
                    this.group_folder_settings()
                        .is_some_and(|settings| settings.target == target)
                })
                .unwrap_or(false)
            {
                return;
            }
            let result = call_group_folder(
                client,
                target.session,
                GROUP_FOLDER_RPC,
                json!({
                    "action": "set", "groupId": target.group, "editor": target.editor, "folder": write.folder,
                    "expectedRevision": write.expected_revision, "operationId": write.operation_id,
                }),
            )
            .await;
            this.update(cx, |this, cx| {
                this.finish_group_folder_write(&target, &write, result, cx);
            })
            .ok();
        })
        .detach();
    }

    fn finish_group_folder_write(
        &mut self,
        target: &GroupFolderTarget,
        write: &GroupFolderWrite,
        result: Result<Value, crate::RpcError>,
        cx: &mut Context<Self>,
    ) {
        let Some(settings) = self.group_folder_settings_mut(target) else {
            return;
        };
        settings.pending = None;
        let mut saved = false;
        match result.map(serde_json::from_value::<GroupFolderReceipt>) {
            Ok(Ok(receipt)) => {
                settings.retry = None;
                match receipt.status {
                    GroupFolderReceiptStatus::Saved => {
                        settings.chosen = None;
                        saved = true;
                    }
                    GroupFolderReceiptStatus::Conflict => {
                        settings.error = Some(tr!("The Group work folder changed. Review the current folder and try again.").into());
                    }
                }
                settings.saved = Some(receipt.snapshot);
            }
            Err(error) if !error.is_connection() => {
                settings.retry = None;
                settings.error = Some(error.message);
            }
            Ok(Err(_)) | Err(_) => {
                // An unknown outcome can only be retried with the identical receipt key and payload.
                settings.error = Some(
                    tr!("Could not confirm the Group work folder was saved. Try again.").into(),
                );
            }
        }
        if saved {
            self.refresh_group(cx);
        }
        cx.notify();
    }

    fn save_group(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(draft) = &self.bots.groups.draft else {
            return;
        };
        let changes = json!({
            "title": draft.title.read(cx).value().trim(), "memberIds": draft.members,
            "adminId": draft.admin, "mode": draft.mode, "ceiling": draft.ceiling,
        });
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
                .placeholder("Group note")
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

    fn open_group_result(&mut self, id: &str, seq: u64, cx: &mut Context<Self>) {
        let groups = &mut self.bots.groups;
        if self.bots.busy || !groups.visible || groups.selected.as_deref() != Some(id) {
            return;
        }
        let Some(request) = groups.results.start(seq) else {
            return;
        };
        let id = id.to_owned();
        let client = self.client.clone();
        cx.notify();
        cx.spawn(async move |this, cx| {
            let response = call(
                client,
                "bots.groups.result",
                json!({ "groupId": id, "seq": seq }),
            )
            .await
            .ok();
            this.update(cx, |this, cx| {
                let groups = &mut this.bots.groups;
                if groups.selected.as_ref() == Some(&id) {
                    groups.results.finish(request, response.as_ref());
                    cx.notify();
                }
            })
            .ok();
        })
        .detach();
    }

    fn search_group(&mut self, before: Option<u64>, cx: &mut Context<Self>) {
        if self.bots.busy {
            return;
        }
        let groups = &self.bots.groups;
        let (Some(id), Some(fields)) = (groups.selected.clone(), &groups.fields) else {
            return;
        };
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
        let mut params = json!({ "groupId": id, "query": query });
        if let Some(before) = before {
            params["before"] = json!(before);
        }
        self.bots.busy = true;
        self.bots.error = None;
        cx.notify();
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            let result = call(client, "bots.groups.find", params).await;
            this.update(cx, |this, cx| {
                this.bots.busy = false;
                let groups = &mut this.bots.groups;
                if groups.selected.as_ref() == Some(&id) {
                    match result {
                        Ok(value) => match serde_json::from_value::<SearchPage>(value) {
                            Ok(next) => {
                                if let Some(found) =
                                    groups.found.as_mut().filter(|_| before.is_some())
                                {
                                    found.page.events.extend(next.events);
                                    found.page.has_more = next.has_more;
                                } else {
                                    groups.found = Some(Search { query, page: next });
                                }
                            }
                            Err(error) => this.bots.error = Some(error.to_string()),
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

    fn post_to_group(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.bots.busy {
            return;
        }
        let review_language = match self.language_setting() {
            threadbear_core::i18n::LanguageSetting::System => None,
            explicit => Some(explicit.name()),
        };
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
            let mut params = json!({ "groupId": id, "text": text, "operationId": operation });
            if let Some(language) = review_language {
                params["reviewLanguage"] = json!(language);
            }
            let result = call(client, "bots.groups.post", params).await;
            this.update_in(cx, |this, window, cx| {
                this.bots.busy = false;
                match result {
                    Ok(_) => {
                        this.bots.groups.pending_post = None;
                        if field.read(cx).value().trim() == text {
                            field.update(cx, |state, cx| state.set_value("", window, cx));
                        }
                        if this.bots.groups.visible {
                            this.load_group_roster(cx);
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
        let loading_roster = groups.roster_read.loading && groups.roster.is_none();
        let disabled =
            self.bots.busy || loading_roster || groups.draft.is_some() || groups.note.is_some();
        let actions = h_flex()
            .gap(px(6.))
            .flex_wrap()
            .child(
                bot_button("bots-new-group", "New group", disabled)
                    .primary()
                    .on_click(cx.listener(|this, _, window, cx| this.edit_group(None, window, cx))),
            )
            .child(
                bot_button(
                    "bots-find-group",
                    if groups.lookup.is_some() {
                        tr!("Close Group search")
                    } else {
                        tr!("Find a group")
                    },
                    disabled || groups.roster.is_none(),
                )
                .on_click(cx.listener(|this, _, window, cx| this.toggle_group_lookup(window, cx))),
            );
        let mut page = v_flex().gap(px(14.)).max_w(px(760.)).child(actions);
        if loading_roster && !self.bots.busy {
            page = page.child(
                div()
                    .text_color(style::secondary_text(cx))
                    .child(tr!("Waiting for the Runner…")),
            );
        }
        let query = groups
            .lookup
            .as_ref()
            .map(|lookup| lookup.input.read(cx).value().trim().to_lowercase());
        if let Some(lookup) = &groups.lookup {
            page = page.child(
                div()
                    .id("bots-group-lookup-field")
                    .test_support()
                    .aria_label(tr!("Search by Group name"))
                    .a11y_role(gpui_kit::Role::GenericContainer)
                    .tip(tr!("Search by Group name, including hidden groups"))
                    .child(Input::new(&lookup.input).disabled(disabled)),
            );
        }
        if let Some(roster) = &groups.roster {
            let listed = roster.listed_groups(groups.selected.as_deref(), query.as_deref());
            if listed.is_empty() && query.is_some() {
                page = page.child(
                    div()
                        .text_color(style::secondary_text(cx))
                        .child(tr!("No matching groups.")),
                );
            }
            let mut tabs = h_flex().gap(px(6.)).flex_wrap();
            for group in listed {
                let id = group.id.clone();
                let picked = group.clone();
                let mut title = group.title.clone();
                if group.pinned {
                    title.push_str(&format!(" · {}", tr!("Pinned")));
                }
                if group.hidden {
                    title.push_str(&format!(" · {}", tr!("Hidden")));
                }
                if group.archived_at.is_some() {
                    title.push_str(&format!(" · {}", tr!("Archived")));
                }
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
                        this.select_group_row(picked.clone(), window, cx);
                    })),
                );
            }
            page = page.child(tabs);
        }
        if let Some(draft) = &groups.draft {
            page = page.child(self.render_group_draft(draft, cx));
        } else if let Some((_, field)) = &groups.note {
            page = page
                .child("Review Group note")
                .child(Textarea::new(field))
                .child(
                    h_flex()
                        .gap(px(6.))
                        .child(
                            bot_button("group-note-approve", "Approve note", self.bots.busy)
                                .primary()
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.save_group_note(window, cx)
                                })),
                        )
                        .child(
                            bot_button("group-note-discard", "Discard draft", self.bots.busy)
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

    fn render_group_draft(&self, draft: &Draft, cx: &mut Context<Self>) -> AnyElement {
        let busy = self.bots.busy;
        let allow_unset = draft.old.is_some()
            && self
                .bots
                .groups
                .roster
                .as_ref()
                .is_some_and(|roster| roster.can_clear_admin);
        let effective_mode = if allow_unset && draft.admin.is_none() {
            "everyone"
        } else {
            draft.mode.as_str()
        };
        let mut page = v_flex().gap(px(8.)).child(Textarea::new(&draft.title));
        if let Some(roster) = &self.bots.groups.roster {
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
            page = page.child(teams);
            if let Some(team) = roster.teams.iter().find(|team| team.id == draft.team_id) {
                for bot in self.bots.list.iter().filter(|bot| {
                    team.member_ids.contains(&bot.id)
                        && bot.privacy.is_none()
                        && bot.archived_at.is_none()
                }) {
                    page = page.child(self.render_group_member(draft, bot, allow_unset, cx));
                }
            }
        }
        for choices in [
            [
                ("admin", "Notify only admin"),
                ("everyone", "Notify everyone in order"),
            ]
            .as_slice(),
            [
                ("ask", "Ask before edits"),
                ("auto", "Auto"),
                ("full", "Full access"),
            ]
            .as_slice(),
        ] {
            let mut row = h_flex().gap(px(6.)).flex_wrap();
            for &(mode, name) in choices {
                row = row.child(
                    bot_button(
                        SharedString::from(format!("group-choice-{mode}")),
                        name,
                        busy || (mode == "admin" && allow_unset && draft.admin.is_none()),
                    )
                    .when(mode == effective_mode || mode == draft.ceiling, |button| {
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
            page = page.child(row);
        }
        page.child(
            h_flex()
                .gap(px(6.))
                .child(
                    bot_button(
                        "group-save",
                        "Save group",
                        busy || draft.members.is_empty() || (!allow_unset && draft.admin.is_none()),
                    )
                    .primary()
                    .on_click(cx.listener(|this, _, window, cx| this.save_group(window, cx))),
                )
                .child(
                    bot_button("group-cancel", "Cancel", busy).on_click(cx.listener(
                        |this, _, _, cx| {
                            this.bots.groups.draft = None;
                            cx.notify();
                        },
                    )),
                ),
        )
        .into_any_element()
    }

    fn render_group_folder(
        &self,
        settings: &GroupFolderSettings,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let mut section = v_flex().gap(px(6.)).child(
            div()
                .font_weight(FontWeight::SEMIBOLD)
                .child(tr!("Working folder")),
        );
        let mut actions = h_flex().gap(px(6.)).flex_wrap();
        let pending = settings.pending;
        let busy = self.bots.busy || pending.is_some();
        if let Some(saved) = &settings.saved {
            section = if let Some(path) = &saved.folder {
                let name = std::path::Path::new(path)
                    .file_name()
                    .and_then(|name| name.to_str())
                    .unwrap_or(path);
                section.child(name.to_owned()).child(
                    div()
                        .id("group-work-folder-path")
                        .test_support()
                        .a11y_role(gpui_kit::Role::GenericContainer)
                        .aria_label(path.clone())
                        .text_color(style::secondary_text(cx))
                        .child(path.clone()),
                )
            } else {
                section.child(tr!("Each Bot's own folder"))
            };
            if let Some(path) = &settings.chosen {
                section = section.child(tr!("Selected folder (not saved)")).child(
                    div()
                        .text_color(style::secondary_text(cx))
                        .child(path.clone()),
                );
            }
            let target = settings.target.clone();
            actions = actions.child(
                bot_button(
                    "group-work-folder-choose",
                    tr!("Choose a folder…"),
                    busy || settings.retry.is_some(),
                )
                .loading(pending == Some(GroupFolderPending::Choose))
                .on_click(cx.listener(move |this, _, window, cx| {
                    this.choose_group_folder(&target, window, cx)
                })),
            );
            let target = settings.target.clone();
            actions = actions.child(
                bot_button(
                    "group-work-folder-save",
                    tr!("Save folder"),
                    busy || settings.chosen.is_none() || settings.retry.is_some(),
                )
                .primary()
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.write_group_folder(&target, GroupFolderAction::Save, cx)
                })),
            );
            if saved.folder.is_some() {
                let target = settings.target.clone();
                actions = actions.child(
                    bot_button(
                        "group-work-folder-clear",
                        tr!("Clear folder"),
                        busy || settings.retry.is_some(),
                    )
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.write_group_folder(&target, GroupFolderAction::Clear, cx)
                    })),
                );
            }
            if settings.retry.is_some() && pending.is_none() {
                let target = settings.target.clone();
                actions = actions.child(
                    bot_button("group-work-folder-retry", tr!("Retry"), busy).on_click(
                        cx.listener(move |this, _, _, cx| {
                            this.write_group_folder(&target, GroupFolderAction::Retry, cx)
                        }),
                    ),
                );
            }
        } else if pending.is_none() {
            actions = actions.child(
                bot_button("group-work-folder-retry-read", tr!("Retry"), busy)
                    .on_click(cx.listener(|this, _, _, cx| this.read_group_folder(cx))),
            );
        }
        if let Some(message) = match pending {
            Some(GroupFolderPending::Read) => Some(tr!("Loading…")),
            Some(GroupFolderPending::Write) => Some(tr!("Saving…")),
            _ => None,
        } {
            section = section.child(div().text_color(style::secondary_text(cx)).child(message));
        }
        if let Some(error) = &settings.error {
            section = section.child(div().text_color(cx.theme().danger).child(error.clone()));
        }
        section.child(actions).into_any_element()
    }

    fn render_group_member(
        &self,
        draft: &Draft,
        bot: &Profile,
        allow_unset: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let id = bot.id.clone();
        let admin = id.clone();
        let present = draft.members.contains(&id);
        let is_admin = draft.admin.as_ref() == Some(&id);
        let busy = self.bots.busy;
        h_flex()
            .gap(px(6.))
            .flex_wrap()
            .child(div().min_w(px(112.)).child(bot.name.clone()))
            .child(
                bot_button(
                    SharedString::from(format!("group-member-{id}")),
                    format!("{} {}", if present { "Remove" } else { "Add" }, bot.name),
                    busy || (!present && draft.members.len() == 12),
                )
                .on_click(cx.listener(move |this, _, _, cx| {
                    if let Some(draft) = &mut this.bots.groups.draft {
                        if present {
                            draft.members.retain(|member| member != &id);
                            if draft.admin.as_ref() == Some(&id) {
                                draft.admin = (!allow_unset)
                                    .then(|| draft.members.first().cloned())
                                    .flatten();
                            }
                        } else {
                            draft.members.push(id.clone());
                            if !allow_unset && draft.admin.is_none() {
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
                        if is_admin && allow_unset {
                            tr!("Unset admin").to_string()
                        } else if is_admin {
                            "Admin".to_owned()
                        } else {
                            "Make admin".to_owned()
                        },
                        busy || (is_admin && !allow_unset),
                    )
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

    fn render_group_memory_button(&self, group: &Group, cx: &mut Context<Self>) -> Option<Button> {
        let selection = self.original_group_memory_view(&group.id)?;
        let page = self.bots.view_revision;
        let session = self.client.connected_session();
        let notice = self.group_memory_notice(&group.id);
        let label = if notice.is_some() {
            tr!("Memory updated")
        } else {
            tr!("Group memory")
        };
        let id = group.id.clone();
        Some(
            bot_button("group-memory", label, self.bots.busy)
                .when(notice.is_some(), |button| {
                    button.tooltip(tr!("Memory updated. Open Group memory"))
                })
                .on_click(cx.listener(move |this, _, _, cx| {
                    if this.bots.busy
                        || this.bots.profile_panel.active()
                        || this.bots.view_revision != page
                        || this.client.connected_session() != session
                        || this.original_group_memory_view(&id) != Some(selection)
                        || (notice.is_some() && this.group_memory_notice(&id) != notice)
                    {
                        return;
                    }
                    this.open_original_group_memory(id.clone(), cx);
                })),
        )
    }

    fn render_group_detail(&self, detail: &Detail, cx: &mut Context<Self>) -> AnyElement {
        let group = &detail.group;
        let busy = self.bots.busy;
        let mut page = v_flex().gap(px(10.)).child(
            div()
                .text_size(px(24.))
                .font_weight(FontWeight::SEMIBOLD)
                .child(group.title.clone()),
        );
        if group.archived_at.is_none() {
            let previous = group.clone();
            let pause = if detail.frozen {
                "bots.groups.resume"
            } else {
                "bots.groups.stop"
            };
            let params = json!({ "groupId": group.id });
            let scheduled = schedules::ScheduleTarget::Group {
                group_id: group.id.clone(),
            };
            let schedule_title = group.title.clone();
            let archive = json!({ "groupId": group.id, "expectedRevision": group.revision, "optionalAdmin": true });
            let settings_id = group.id.clone();
            let task_group = group.id.clone();
            let original_settings = self.bots.profile_panel.group_settings_available;
            page = page.child(
                h_flex()
                    .gap(px(6.))
                    .flex_wrap()
                    .child(
                        bot_button("group-settings", tr!("Group settings"), busy).on_click(
                            cx.listener(move |this, _, window, cx| {
                                if original_settings {
                                    this.open_original_group_settings(settings_id.clone(), cx);
                                } else {
                                    this.edit_group(Some(previous.clone()), window, cx);
                                }
                            }),
                        ),
                    )
                    .when(original_settings, |row| {
                        let group = group.clone();
                        row.child(
                            bot_button(
                                "group-members-permissions",
                                tr!("Edit members and permission limit"),
                                busy,
                            )
                            .on_click(cx.listener(
                                move |this, _, window, cx| {
                                    this.edit_group(Some(group.clone()), window, cx);
                                },
                            )),
                        )
                    })
                    .children(self.render_group_memory_button(group, cx))
                    .when(self.original_task_view_available(), |row| {
                        row.child(
                            bot_button("group-task-view", tr!("Task Reader"), busy).on_click(
                                cx.listener(move |this, _, _, cx| {
                                    this.open_original_task_view(
                                        super::tasks::TaskViewTarget::Group {
                                            group_id: task_group.clone(),
                                        },
                                        cx,
                                    )
                                }),
                            ),
                        )
                    })
                    .child(
                        bot_button(
                            "group-stop-resume",
                            if detail.frozen { "Resume" } else { "Stop work" },
                            busy,
                        )
                        .on_click(cx.listener(
                            move |this, _, window, cx| {
                                this.group_action(pause, params.clone(), window, cx)
                            },
                        )),
                    )
                    .when(self.bots.schedules_available, |row| {
                        row.child(
                            bot_button("group-schedule", tr!("Scheduled Tasks"), busy).on_click(
                                cx.listener(move |this, _, window, cx| {
                                    this.open_selected_schedules(
                                        scheduled.clone(),
                                        schedule_title.clone(),
                                        window,
                                        cx,
                                    )
                                }),
                            ),
                        )
                    })
                    .child(bot_button("group-archive", "Archive group", busy).on_click(
                        cx.listener(move |this, _, window, cx| {
                            this.group_action("bots.groups.archive", archive.clone(), window, cx)
                        }),
                    )),
            );
        }
        if detail.queued != 0 {
            page = page.child(
                div()
                    .text_color(style::secondary_text(cx))
                    .child(format!("Queued messages: {}", detail.queued)),
            );
        }
        if let Some(round) = &detail.round {
            for slot in &round.slots {
                let summary = slot.thread_id.as_ref().and_then(|id| self.threads.get(id));
                let status = match slot.status.as_str() {
                    "speaking" if summary.is_some_and(|t| t.needs_you) => "Waiting for you",
                    "speaking" => "Working",
                    "waiting" => "Queued",
                    "done" => "Finished",
                    "failed" => "Failed",
                    _ => "Stopped",
                };
                let mut row = h_flex()
                    .gap(px(8.))
                    .child(format!("{} · {status}", slot.name));
                if let Some(id) = &slot.thread_id {
                    let thread = id.clone();
                    row = row.child(
                        bot_button(
                            SharedString::from(format!("group-call-{}", slot.call_id)),
                            "Open thread",
                            summary.is_none(),
                        )
                        .on_click(cx.listener(
                            move |this, _, window, cx| {
                                this.open_thread_from_page(thread.clone(), window, cx)
                            },
                        )),
                    );
                }
                page = page.child(row);
            }
        }
        for task in &detail.tasks {
            let thread = task.thread_id.clone();
            let enabled = self.threads.contains_key(&thread);
            let status = match task.status.as_str() {
                "reserved" | "queued" => "Queued",
                "running" | "waiting_work" => "Working",
                "completed" => "Finished",
                "failed" => "Failed",
                _ => "Stopped",
            };
            page = page.child(
                h_flex()
                    .gap(px(8.))
                    .child(format!("{} · {status}", task.title))
                    .child(
                        bot_button(
                            SharedString::from(format!("group-task-{}", task.id)),
                            "Open background task",
                            !enabled,
                        )
                        .on_click(cx.listener(
                            move |this, _, window, cx| {
                                this.open_thread_from_page(thread.clone(), window, cx)
                            },
                        )),
                    ),
            );
        }
        if let Some(fields) = &self.bots.groups.fields {
            let before = self
                .bots
                .groups
                .found
                .as_ref()
                .filter(|found| found.page.has_more)
                .and_then(|found| found.page.events.last().map(|row| row.seq));
            if group.archived_at.is_none() {
                page = page
                    .child(
                        div()
                            .id("group-message-field")
                            .test_support()
                            .aria_label("Group message")
                            .a11y_role(gpui_kit::Role::GenericContainer)
                            .tip("Group message")
                            .child(Textarea::new(&fields.post)),
                    )
                    .child(
                        bot_button("group-post", "Post to group", busy)
                            .primary()
                            .on_click(
                                cx.listener(|this, _, window, cx| this.post_to_group(window, cx)),
                            ),
                    );
            }
            page = page.child(
                h_flex()
                    .gap(px(6.))
                    .flex_wrap()
                    .child(
                        div()
                            .id("group-search-field")
                            .test_support()
                            .aria_label("Search Group history")
                            .a11y_role(gpui_kit::Role::GenericContainer)
                            .tip("Search Group history")
                            .child(Textarea::new(&fields.search)),
                    )
                    .child(
                        bot_button("group-find", "Search history", busy)
                            .on_click(cx.listener(|this, _, _, cx| this.search_group(None, cx))),
                    )
                    .children(before.map(|before| {
                        bot_button("group-find-more", tr!("Older results"), busy).on_click(
                            cx.listener(move |this, _, _, cx| this.search_group(Some(before), cx)),
                        )
                    })),
            );
        }
        page.child(self.render_group_rows(detail, cx))
            .into_any_element()
    }

    fn render_group_rows(&self, detail: &Detail, cx: &mut Context<Self>) -> AnyElement {
        let group = &detail.group;
        let busy = self.bots.busy;
        let results = &self.bots.groups.results;
        let mut page = v_flex().gap(px(10.));
        let search = self.bots.groups.found.as_ref();
        let rows = search.map_or(&detail.events, |found| &found.page.events);
        for row in rows {
            if let Some(text) = &row.text {
                let author = row
                    .member_id
                    .as_deref()
                    .and_then(|id| self.bots.list.iter().find(|bot| bot.id == id))
                    .map_or(if row.kind == "post" { "You" } else { "Group" }, |bot| {
                        bot.name.as_str()
                    });
                let seq = row.seq;
                let (shown, result_view) = results.display(seq, text);
                let shown = shown.to_owned();
                let note: String = text.chars().take(250).collect();
                let reply = row.result.is_some();
                page = page.child(
                    v_flex()
                        .gap(px(3.))
                        .child(
                            div()
                                .font_weight(FontWeight::SEMIBOLD)
                                .child(author.to_owned()),
                        )
                        .when(reply && result_view != GroupResultView::Expanded, |line| {
                            let id = group.id.clone();
                            let label = if result_view == GroupResultView::Unavailable {
                                tr!("Retry full result")
                            } else {
                                tr!("Open full result")
                            };
                            line.child(
                                bot_button(
                                    SharedString::from(format!("group-result-{seq}")),
                                    label,
                                    busy || results.pending.is_some(),
                                )
                                .loading(result_view == GroupResultView::Loading)
                                .on_click(cx.listener(
                                    move |this, _, _, cx| this.open_group_result(&id, seq, cx),
                                )),
                            )
                        })
                        .when(
                            reply && result_view == GroupResultView::Unavailable,
                            |line| {
                                let message = tr!("Could not load the full result.");
                                line.child(
                                    div()
                                        .id(SharedString::from(format!("group-result-error-{seq}")))
                                        .test_support()
                                        .a11y_role(gpui_kit::Role::GenericContainer)
                                        .aria_label(message)
                                        .text_color(cx.theme().danger)
                                        .child(message),
                                )
                            },
                        )
                        .when(reply && group.archived_at.is_none(), |line| {
                            line.child(
                                bot_button(
                                    SharedString::from(format!("group-note-{seq}")),
                                    "Review as note",
                                    busy,
                                )
                                .on_click(cx.listener(
                                    move |this, _, window, cx| {
                                        this.review_group_note(seq, note.clone(), window, cx)
                                    },
                                )),
                            )
                        })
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

#[cfg(test)]
mod tests {
    use super::{GroupResultView, GroupResults, GroupsState};
    use serde_json::json;

    #[test]
    fn incomplete_group_result_keeps_the_preview_and_can_retry() {
        use GroupResultView::*;
        let mut results = GroupResults::default();
        let preview = "長い返信の冒頭";
        let full = format!("{preview}\n{}\n最後の一文", "長".repeat(5000));

        assert_eq!(results.display(17, preview), (preview, Preview));
        let request = results.start(17).unwrap();
        assert_eq!(results.display(17, preview), (preview, Loading));
        assert_eq!(results.start(17), None);
        results.finish(request, Some(&json!({"text": "別の抜粋", "whole": false})));
        assert_eq!(results.display(17, preview), (preview, Unavailable));

        let retry = results.start(17).unwrap();
        assert_eq!(results.display(17, preview), (preview, Loading));
        results.finish(retry, Some(&json!({"text": full.as_str(), "whole": true})));
        assert_eq!(results.display(17, preview), (full.as_str(), Expanded));
        assert_eq!(results.start(17), None);
    }

    #[test]
    fn group_result_failures_do_not_change_other_rows() {
        use GroupResultView::*;
        let mut results = GroupResults::default();
        let first = results.start(8).unwrap();
        results.finish(
            first,
            Some(&json!({"text": "first complete", "whole": true})),
        );
        let second = results.start(9).unwrap();
        results.finish(second, None); // RPC error
        let third = results.start(10).unwrap();
        results.finish(third, Some(&json!({"text": "not marked complete"})));
        assert_eq!(
            results.display(8, "first preview"),
            ("first complete", Expanded)
        );
        assert_eq!(
            results.display(9, "second preview"),
            ("second preview", Unavailable)
        );
        assert_eq!(
            results.display(10, "third preview"),
            ("third preview", Unavailable)
        );

        // A successful open still replaces the previously expanded result.
        let retry = results.start(9).unwrap();
        results.finish(
            retry,
            Some(&json!({"text": "second complete", "whole": true})),
        );
        assert_eq!(
            results.display(8, "first preview"),
            ("first preview", Preview)
        );
        assert_eq!(
            results.display(9, "second preview"),
            ("second complete", Expanded)
        );
        assert_eq!(
            results.display(10, "third preview"),
            ("third preview", Unavailable)
        );
    }

    #[test]
    fn old_group_result_cannot_complete_a_new_selection_with_the_same_sequence() {
        use GroupResultView::*;
        let mut groups = GroupsState::default();
        groups.set_selection(Some("alpha".into()));
        let failed = groups.results.start(24).unwrap();
        groups.results.finish(failed, None);
        let old = groups.results.start(25).unwrap();
        groups.set_selection(Some("beta".into()));
        assert_eq!(
            groups.results.display(24, "beta preview"),
            ("beta preview", Preview)
        );
        assert_eq!(
            groups.results.display(25, "beta preview"),
            ("beta preview", Preview)
        );

        groups.set_selection(Some("alpha".into()));
        let results = &mut groups.results;
        let next = results.start(25).unwrap();
        results.finish(old, Some(&json!({"text": "old full text", "whole": true})));
        assert_eq!(
            results.display(25, "alpha preview"),
            ("alpha preview", Loading)
        );
        results.finish(
            next,
            Some(&json!({"text": "current full text", "whole": true})),
        );
        results.finish(old, None);
        assert_eq!(
            results.display(25, "alpha preview"),
            ("current full text", Expanded)
        );
    }
}

#[cfg(test)]
mod group_roster_tests {
    use super::{Group, Roster, RosterRead};
    use serde_json::json;

    fn group(id: &str, pinned: bool, hidden: bool, activity_ms: Option<i64>) -> Group {
        let mut object = json!({
            "id": id, "title": format!("Group {id}"), "teamId": "team", "revision": 1,
            "memberIds": [], "mode": "everyone", "ceiling": "ask", "pinned": pinned, "hidden": hidden,
        });
        if let Some(ms) = activity_ms {
            object["activityAtMs"] = json!(ms);
        }
        serde_json::from_value(object).unwrap()
    }

    fn roster(groups: Vec<Group>) -> Roster {
        Roster {
            groups,
            teams: vec![],
            can_clear_admin: false,
        }
    }

    fn ids<'a>(roster: &'a Roster, selected: Option<&str>, query: Option<&str>) -> Vec<&'a str> {
        roster
            .listed_groups(selected, query)
            .into_iter()
            .map(|group| group.id.as_str())
            .collect()
    }

    #[test]
    fn pinned_then_newest_with_stable_ties_and_absent_times() {
        let roster = roster(vec![
            group("missing-b", false, false, None),
            group("tie-b", false, false, Some(10)),
            group("pinned-old", true, false, Some(-1)),
            group("tie-a", false, false, Some(10)),
            group("newest", false, false, Some(i64::MAX)),
            group("pinned-new", true, false, Some(0)),
            group("missing-a", false, false, None),
            group("pinned-missing", true, false, None),
        ]);
        assert_eq!(
            ids(&roster, None, None),
            [
                "pinned-new",
                "pinned-old",
                "pinned-missing",
                "newest",
                "tie-b",
                "tie-a",
                "missing-b",
                "missing-a",
            ]
        );
    }

    #[test]
    fn missing_times_from_an_old_runner_preserve_each_pin_tier() {
        let roster = roster(vec![
            group("b", false, false, None),
            group("pinned-b", true, false, None),
            group("a", false, false, None),
            group("pinned-a", true, false, None),
        ]);
        assert_eq!(ids(&roster, None, None), ["pinned-b", "pinned-a", "b", "a"]);
    }

    #[test]
    fn reordering_keeps_selected_identity_and_name_search_ranking() {
        let roster = roster(vec![
            group("hidden", false, true, Some(4)),
            group("selected", false, false, Some(1)),
            group("active", false, false, Some(3)),
            group("pinned", true, false, Some(2)),
        ]);
        assert_eq!(
            ids(&roster, Some("selected"), None),
            ["pinned", "active", "selected"]
        );
        assert_eq!(
            roster.selection(Some("selected")).as_deref(),
            Some("selected")
        );
        assert_eq!(
            ids(&roster, Some("hidden"), None),
            ["pinned", "hidden", "active", "selected"]
        );
        assert_eq!(roster.selection(Some("hidden")).as_deref(), Some("hidden"));
        assert_eq!(
            ids(&roster, None, Some("group")),
            ["pinned", "hidden", "selected", "active"]
        );
        assert_eq!(
            ids(&roster, None, Some("")),
            ["pinned", "hidden", "selected", "active"]
        );
    }

    #[test]
    fn reads_invalidated_in_flight_are_discarded_and_coalesced() {
        let mut read = RosterRead::default();
        assert!(read.start());
        assert!(!read.start()); // A post arrived before the old snapshot.
        assert!(!read.start()); // A second notification needs no extra read.
        assert!(!read.finish());
        assert!(read.start());
        assert!(read.finish());
        assert!(!read.loading);
    }
}

#[cfg(test)]
mod group_folder_tests {
    use super::{FolderPickError, GroupFolderTarget, picked_group_folder};
    use std::path::PathBuf;

    #[test]
    fn chooser_preserves_unicode_and_whitespace_verbatim() {
        let path = "/work/ 選択したフォルダ ";
        assert_eq!(
            picked_group_folder(Some(vec![PathBuf::from(path)])),
            Ok(Some(path.into()))
        );
    }

    #[test]
    fn cancel_and_invalid_choices_do_not_produce_a_folder() {
        assert_eq!(picked_group_folder(None), Ok(None));
        assert_eq!(
            picked_group_folder(Some(vec![])),
            Err(FolderPickError::Selection)
        );
        assert_eq!(
            picked_group_folder(Some(vec!["/one".into(), "/two".into()])),
            Err(FolderPickError::Selection)
        );
        #[cfg(unix)]
        {
            use std::{ffi::OsString, os::unix::ffi::OsStringExt};
            let non_utf8 = OsString::from_vec(b"/work/\xff".to_vec());
            assert_eq!(
                picked_group_folder(Some(vec![non_utf8.into()])),
                Err(FolderPickError::Encoding)
            );
        }
    }

    #[test]
    fn stale_folder_results_fail_the_exact_target_check() {
        let target = GroupFolderTarget {
            group: "alpha".into(),
            editor: "first".into(),
            page: 3,
            session: 5,
        };
        assert!(target.is_current("alpha", "first", 3, Some(5)));
        assert!(!target.is_current("beta", "first", 3, Some(5)));
        assert!(!target.is_current("alpha", "reopened", 3, Some(5)));
        assert!(!target.is_current("alpha", "first", 4, Some(5)));
        assert!(!target.is_current("alpha", "first", 3, Some(6)));
        assert!(!target.is_current("alpha", "first", 3, None));
    }
}

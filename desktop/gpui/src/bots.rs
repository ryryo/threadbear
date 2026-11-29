//! Bot profiles and their conversations on the local Runner.
use crate::a11y::A11yRole as _;
use crate::app::Threadbear;
use crate::shell::SidebarMode;
use crate::style::{self, px};
use crate::tips::Tip as _;
use crate::{call, now_ms};
use gpui_kit::base::TestSupportExt as _;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::input::{Textarea, TextareaState};
use gpui_kit::component::{
    h_flex, v_flex, ActiveTheme as _, Disableable as _, Selectable as _, Sizable as _,
};
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde::Deserialize;
use serde_json::{json, Value};
use threadbear_core::inbox::ThreadSummary;
use threadbear_core::tr;

mod groups;
mod managed_restore;
pub(crate) mod marks;
mod navigation;
mod note_erasure;
mod profile_panel;
mod roster;
mod schedules;
mod tasks;
mod teams;
mod workspace_move;
use tasks::TaskCard;
use teams::TeamCard;

const EXPERIMENT: &str = "nativeBots";

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Profile {
    id: String,
    name: String,
    role: String,
    instructions: String,
    revision: u64,
    #[serde(default)]
    avatar: Value,
    roster_mark: Option<marks::RosterMark>,
    #[serde(skip)]
    pictures: std::sync::OnceLock<marks::Pictures>,
    archived_at: Option<String>,
    current_conversation_id: Option<String>,
    model_binding: Option<ModelBinding>,
    permission_ceiling: Option<String>,
    review_enabled: Option<bool>,
    tidy_enabled: Option<bool>,
    privacy: Option<Privacy>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Privacy {
    folder: String,
    operation_id: String,
    moving: Option<Vec<String>>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ModelBinding {
    account_id: String,
    model: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Conversation {
    id: Option<String>,
    thread_id: String,
}

#[derive(Deserialize)]
struct Details {
    bot: Profile,
    conversations: Vec<Conversation>,
    #[serde(default)]
    capabilities: Capabilities,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Capabilities {
    #[serde(default)]
    reviews: bool,
    #[serde(default)]
    privacy: bool,
    #[serde(default)]
    scoped_memory: bool,
    #[serde(default)]
    requests: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RequestCard {
    id: String,
    revision: u64,
    target_bot_id: String,
    target_thread_id: String,
    parent_request_id: Option<String>,
    when: String,
    state: RequestStatus,
}

#[derive(Deserialize)]
struct RequestStatus {
    status: String,
    late: Option<serde::de::IgnoredAny>,
    reply: Option<serde::de::IgnoredAny>,
    reason: Option<String>,
    #[serde(default)]
    failed: bool,
}

impl RequestStatus {
    fn has_result(&self) -> bool {
        matches!(self.status.as_str(), "returning" | "returned")
            || self.late.is_some()
            || self.reply.is_some()
    }

    fn label(&self) -> &'static str {
        match self.status.as_str() {
            "admitted" => tr!("Accepted"),
            "queued" => tr!("Queued"),
            "running" => tr!("In progress"),
            "returning" => tr!("Returning result"),
            "returned" if self.failed => tr!("Failed with result"),
            "returned" => tr!("Result received"),
            "failed" => tr!("Failed"),
            "uncertain" => tr!("Delivery unconfirmed"),
            "cancelled" => tr!("Cancelled"),
            "abandoned" if self.late.is_some() => tr!("Reply arrived after giving up"),
            "abandoned" => tr!("Gave up waiting"),
            _ => tr!("Status unavailable"),
        }
    }
}

#[derive(Deserialize)]
struct RequestResult {
    text: String,
    whole: bool,
}

type RequestView = (String, u64, u64); // Originating Thread, view revision, connection session.

#[derive(Default)]
struct RequestOperation {
    serial: u64,
    active: Option<RequestView>,
}

impl RequestOperation {
    fn begin(&mut self, view: RequestView) -> u64 {
        self.serial = self.serial.wrapping_add(1);
        self.active = Some(view);
        self.serial
    }

    fn busy(&self, visible: Option<&RequestView>) -> bool {
        self.active
            .as_ref()
            .is_some_and(|view| Some(view) == visible)
    }

    fn is_current(&self, serial: u64, visible: Option<&RequestView>) -> bool {
        self.serial == serial && self.busy(visible)
    }

    fn finish(&mut self, serial: u64, visible: Option<&RequestView>) -> bool {
        let current = self.is_current(serial, visible);
        if self.serial == serial {
            self.active = None;
        }
        current
    }
}

#[cfg(test)]
mod request_operation_tests {
    use super::{RequestOperation, RequestView};

    fn view(thread: &str, revision: u64, session: u64) -> RequestView {
        (thread.into(), revision, session)
    }

    #[test]
    fn only_the_original_visible_view_can_reconcile_a_cancel() {
        let origin = view("original", 1, 1);
        let mut operation = RequestOperation::default();
        for stale in [
            None,
            Some(view("sibling", 1, 1)),
            Some(view("original", 2, 1)),
            Some(view("original", 1, 2)),
        ] {
            let cancel = operation.begin(origin.clone());
            assert!(!operation.is_current(cancel, stale.as_ref()));
            assert!(!operation.finish(cancel, stale.as_ref()));
            assert!(!operation.busy(Some(&origin)));
        }
        let cancel = operation.begin(origin.clone());
        assert!(operation.is_current(cancel, Some(&origin)));
        assert!(operation.finish(cancel, Some(&origin)));
        assert!(!operation.finish(cancel, Some(&origin)));
    }

    #[test]
    fn a_superseded_read_or_write_cannot_clear_the_new_operations_busy_state() {
        let origin = view("original", 1, 1);
        let mut operation = RequestOperation::default();
        let earlier = operation.begin(origin.clone());
        let current = operation.begin(origin.clone());
        assert!(!operation.finish(earlier, Some(&origin)));
        assert!(operation.busy(Some(&origin)));
        assert!(operation.finish(current, Some(&origin)));
    }
}

#[derive(Clone, Deserialize)]
struct MemoryScope {
    kind: String,
    id: String,
    title: String,
    archived: bool,
}

impl MemoryScope {
    fn target(&self) -> Value {
        json!({ "kind": self.kind, "id": self.id })
    }
}

#[derive(Deserialize)]
struct ReviewReport {
    id: String,
    source: ReviewSource,
    changes: Vec<ReviewChange>,
    diagnostic: Option<String>,
    rejected: u64,
    usage: Option<ReviewUsage>,
}

#[derive(Deserialize)]
struct ReviewSource {
    model: String,
    first: u64,
    through: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReviewUsage {
    input_tokens: Option<u64>,
    output_tokens: Option<u64>,
    notional_usd: Option<f64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReviewChange {
    op: String,
    decision: String,
    text: Option<String>,
    before: Option<String>,
    accepted_text: Option<String>,
    retained_entry_id: Option<String>,
}

impl ReviewChange {
    fn retained(&self) -> bool {
        self.decision == "approved" && self.op == "add" && self.retained_entry_id.is_some()
    }
}

#[derive(Deserialize)]
struct ReviewList {
    reports: Vec<ReviewReport>,
    unavailable: Option<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct ReviewTarget {
    bot_id: String,
    thread_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct ReviewView {
    target: ReviewTarget,
    page: u64,
    session: u64,
}

#[derive(Default)]
struct ReviewRefresh {
    view: Option<ReviewView>,
    next_read: u64,
    reading: Option<u64>,
    queued: bool,
    writing: bool,
    error: Option<String>,
}

impl ReviewRefresh {
    fn observe(&mut self, view: Option<ReviewView>) {
        if self.view != view {
            self.view = view;
            self.reading = None;
            self.queued = self.view.is_some();
            self.error = None;
        }
    }

    fn note(&mut self, target: &ReviewTarget) -> bool {
        let matches = self
            .view
            .as_ref()
            .is_some_and(|view| &view.target == target);
        self.queued |= matches;
        matches
    }

    fn start(&mut self) -> Option<(u64, ReviewView)> {
        if !self.queued || self.reading.is_some() || self.writing {
            return None;
        }
        let view = self.view.clone()?;
        self.queued = false;
        self.next_read = self.next_read.wrapping_add(1);
        self.reading = Some(self.next_read);
        Some((self.next_read, view))
    }

    fn settle(&mut self, read: u64) -> bool {
        if self.reading != Some(read) {
            return false;
        }
        self.reading = None;
        // A later notice or write made this snapshot stale, even for the same view.
        !self.queued && !self.writing
    }

    fn begin_write(&mut self) {
        self.writing = true;
        self.queued |= self.reading.is_some();
    }

    fn end_write(&mut self, target: &ReviewTarget, saved: bool) {
        self.writing = false;
        if saved {
            self.note(target);
        }
    }

    fn pending(&self) -> bool {
        self.queued || self.reading.is_some()
    }
}

#[derive(Clone, Deserialize)]
struct Note {
    id: String,
    text: String,
    pinned: bool,
    until: Option<String>,
    topic: Option<String>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Change {
    id: String,
    time: String,
    op: String,
    before: Option<String>,
    after: Option<String>,
    restored: Option<String>,
    entry_id: Option<String>,
    erased_entry_id: Option<String>,
    erasure_target: Option<String>,
}

#[derive(Clone, Copy, Default, PartialEq, Eq)]
enum Tab {
    #[default]
    Conversations,
    Memory,
    Reviews,
    Requests,
    Tasks,
    Settings,
}

#[derive(Clone)]
enum Edit {
    New,
    Name,
    Role,
    Instructions,
    Note(Option<String>),
    Privacy,
    Review(ReviewTarget, String, usize),
    RequestRerun(String, u64),
    NewTeam,
    RenameTeam(String, u64),
    GrantChief(String, u64, String),
    TaskStart,
    TaskWrite(String),
    TaskRetry(String, u64),
    Worker(String, String),
}

impl Edit {
    fn label(&self) -> &'static str {
        match self {
            Self::New | Self::Name => tr!("Bot name"),
            Self::Role => tr!("Role"),
            Self::Instructions => tr!("Instructions"),
            Self::Note(_) => tr!("Note"),
            Self::Privacy => tr!("Dedicated work folder"),
            Self::Review(..) => tr!("Proposed note"),
            Self::RequestRerun(_, _) => tr!("Instructions for the new run"),
            Self::NewTeam | Self::RenameTeam(..) => tr!("Team name"),
            Self::GrantChief(..) => tr!("Management grants"),
            Self::TaskStart => tr!("Task title on the first line, then the brief"),
            Self::TaskWrite(_) => tr!("Instruction for the task"),
            Self::TaskRetry(_, _) => tr!("Brief for the new task run"),
            Self::Worker(_, _) => tr!("Instructions for the other Runner"),
        }
    }
}

struct Editor {
    kind: Edit,
    field: Entity<TextareaState>,
    // Edits keep the revision seen at the start, including after reloads.
    revision: Option<u64>,
    memory_revision: Option<String>,
}

#[derive(Deserialize)]
struct BotWorkerTarget {
    id: String,
    name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BotWorkerRequest {
    request_id: String,
    target_runner_id: String,
    state: BotWorkerState,
    result: Option<BotWorkerReply>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BotWorkerReply {
    thread_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum BotWorkerState {
    Queued,
    Running,
    Done,
    Expired,
    #[serde(other)]
    Unknown,
}

#[derive(Default)]
pub(crate) struct BotsState {
    offered: bool,
    available: bool,
    requests_available: bool,
    request_abandonment: bool,
    tasks_available: bool,
    task_view: tasks::TaskViewState,
    workers_available: bool,
    worker_choices: Option<(String, Vec<BotWorkerTarget>)>,
    worker_history: Option<(String, Vec<BotWorkerRequest>)>,
    teams_available: bool,
    show_teams: bool,
    schedules_available: bool,
    show_schedules: bool,
    schedule_rows: Vec<Value>,
    schedule_panel: schedules::SchedulePanel,
    groups: groups::GroupsState,
    workspace_move: workspace_move::WorkspaceMove,
    roster: roster::RosterOperations,
    restore: managed_restore::ManagedRestore,
    note_erasure: Option<note_erasure::ErasureStatus>,
    profile_panel: profile_panel::ProfilePanel,
    teams: Vec<TeamCard>,
    selected_team: Option<String>,
    reason: Option<String>,
    list: Vec<Profile>,
    selected: Option<String>,
    detail: Option<Details>,
    tab: Tab,
    source: Option<String>,
    notes: Vec<Note>,
    changes: Vec<Change>,
    more: Option<String>,
    scopes: Vec<MemoryScope>,
    scope: Option<MemoryScope>,
    memory_revision: Option<String>,
    review_refresh: ReviewRefresh,
    review_list: Option<(ReviewTarget, ReviewList)>,
    requests: Vec<RequestCard>,
    request_result: Option<(String, RequestResult)>,
    request_view: Option<RequestView>,
    request_operation: RequestOperation,
    tasks: Vec<TaskCard>,
    task_more: Option<String>,
    task_result: Option<(String, RequestResult)>,
    editor: Option<Editor>,
    pending_conversation: Option<(String, String)>,
    conversation_navigation: bool,
    navigation: navigation::Navigation,
    pub(crate) view_revision: u64,
    opening_conversation: Option<String>,
    pending_write: Option<(&'static str, Value, String)>,
    operation: u64,
    busy: bool,
    error: Option<String>,
}

impl Threadbear {
    pub(crate) fn bots_on(&self) -> bool {
        self.runner_settings_state
            .experiment_on(EXPERIMENT)
            .unwrap_or_else(|| self.bots.offered || self.experiment_on(EXPERIMENT))
    }

    pub(crate) fn discover_bots(&mut self, cx: &mut Context<Self>) {
        let Some(session) = self.client.connected_session() else {
            return;
        };
        let connection = navigation::Connection {
            client: self.client.clone(),
            session,
        };
        cx.spawn(async move |this, cx| {
            let status = navigation::navigation_rpc(&connection, "bots.status", json!({})).await;
            this.update(cx, |this, cx| {
                if !connection.current(this) {
                    return;
                }
                let value = status.ok().and_then(Result::ok).unwrap_or_default();
                this.bots.offered = value["enabled"].as_bool().unwrap_or(false);
                this.bots.available = value["available"].as_bool().unwrap_or(false);
                this.bots.requests_available = value["requests"].as_bool().unwrap_or(false);
                this.bots.tasks_available = value["tasks"].as_bool().unwrap_or(false);
                this.bots.task_view.available = value["taskView"].as_bool().unwrap_or(false);
                this.bots.task_view.approvals_available =
                    value["taskApprovals"].as_bool().unwrap_or(false);
                this.bots.request_abandonment =
                    value["requestAbandonment"].as_bool().unwrap_or(false);
                this.bots.workers_available = value["workers"].as_bool().unwrap_or(false);
                this.bots.teams_available = value["teams"].as_bool().unwrap_or(false);
                this.bots.schedules_available = value["schedules"].as_bool().unwrap_or(false);
                this.bots.schedule_panel.available =
                    value["schedulePanel"].as_bool().unwrap_or(false);
                this.bots.workspace_move.available =
                    value["workspaceMoves"].as_bool().unwrap_or(false);
                this.bots.groups.available = value["groups"].as_bool().unwrap_or(false);
                this.bots.roster.available = value["rosterOperations"].as_bool().unwrap_or(false);
                this.bots.restore.available =
                    value["managedMemoryRestore"].as_bool().unwrap_or(false);
                this.bots.profile_panel.available =
                    value["profilePanel"].as_bool().unwrap_or(false);
                this.bots.profile_panel.creation_available =
                    value["createPanel"].as_bool().unwrap_or(false);
                this.bots.profile_panel.group_memory_available =
                    value["groupMemoryPanel"].as_bool().unwrap_or(false);
                this.bots.profile_panel.group_settings_available = cfg!(target_os = "macos")
                    && value["groupSettingsPanel"].as_bool().unwrap_or(false);
                this.bots.conversation_navigation =
                    value["conversationNavigation"].as_bool().unwrap_or(false);
                this.bots.navigation.confirmation =
                    value["conversationNavigationConfirmation"].as_bool() == Some(true);
                this.bots.navigation.connection = Some(connection);
                if !this.bots.navigation.confirmation {
                    this.cancel_bot_navigation();
                }
                this.bots.reason = value["reason"].as_str().map(str::to_owned);
                if this.bots.available && this.home_page() == Some(SidebarMode::Bots) {
                    this.load_bot_list(cx);
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    pub(crate) fn open_bots(&mut self, cx: &mut Context<Self>) {
        self.unfold_threads(cx);
        self.set_mode(SidebarMode::Bots, cx);
        self.discover_bots(cx);
    }

    fn load_bot_list(&mut self, cx: &mut Context<Self>) {
        if self.bots.busy || self.bots.navigation.busy() {
            return;
        }
        self.bots.busy = true;
        let client = self.client.clone();
        cx.notify();
        cx.spawn(async move |this, cx| {
            let result = call(client, "bots.list", json!({ "includeRosterMarks": true })).await;
            this.update(cx, |this, cx| {
                this.bots.busy = false;
                match result {
                    Ok(value) => {
                        this.bots.list =
                            serde_json::from_value(value["bots"].clone()).unwrap_or_default();
                        this.bots.error = None;
                        if let Some(id) = this.bots.selected.clone() {
                            this.load_bot(id, cx);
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

    fn select_bot(&mut self, id: String, source: Option<String>, cx: &mut Context<Self>) {
        if self.bots.busy || self.bots.editor.is_some() {
            return;
        }
        self.cancel_bot_navigation();
        self.bots.show_teams = false;
        self.bots.show_schedules = false;
        self.bots.groups.visible = false;
        self.bots.workspace_move.visible = false;
        self.bots.roster.close_attachment();
        self.dismiss_bot_profile(false, cx);
        self.bots.selected = Some(id.clone());
        self.bots.detail = None;
        self.bots.source = source;
        self.bots.scope = None;
        self.bots.request_result = None;
        self.bots.tab = if self.bots.source.is_some() {
            Tab::Memory
        } else {
            Tab::Conversations
        };
        self.load_bot(id, cx);
    }

    pub(crate) fn show_bot_details(&mut self, id: String, settings: bool, cx: &mut Context<Self>) {
        if self.bots.busy || self.bots.editor.is_some() {
            return;
        }
        self.set_mode(SidebarMode::Bots, cx);
        self.select_bot(id, None, cx);
        if settings {
            self.bots.tab = Tab::Settings;
        }
    }

    fn navigate_bot_conversation(
        &mut self,
        bot_id: String,
        target: Option<(String, String)>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.bots.busy || self.bots.editor.is_some() {
            return;
        }
        // Do not use a previous connection's status to choose either wire path.
        let Some(connection) = self
            .bots
            .navigation
            .connection
            .clone()
            .filter(|c| c.current(self))
        else {
            return;
        };
        let confirmation = self.bots.navigation.confirmation;
        if !self.bots.conversation_navigation && !confirmation {
            if let Some((_, thread_id)) = target {
                self.open_thread_from_page(thread_id, window, cx);
            } else {
                self.select_bot(bot_id, None, cx);
            }
            return;
        }
        let direct = target.as_ref().map(|(_, thread)| thread.clone());
        let target = target.or_else(|| {
            let thread = self
                .selected
                .as_deref()
                .and_then(|id| self.threads.get(id))?;
            let link = thread.bot_link.as_ref()?;
            (link.bot_id == bot_id
                && link.task_id.is_none()
                && link.group_id.is_none()
                && thread.runner_id.is_none()
                && thread.moving.is_none()
                && !thread.is_archived())
            .then(|| (link.conversation_id.clone(), thread.id.clone()))
        });
        if confirmation {
            self.resolve_bot_navigation(connection, bot_id, direct, target, window, cx);
            return;
        }
        let mut params = json!({ "botId": bot_id });
        if let Some((conversation, thread)) = &target {
            params["target"] = json!({ "conversationId": conversation, "threadId": thread });
        }
        let revision = self.bots.view_revision;
        self.bots.opening_conversation = Some(bot_id.clone());
        self.bots.busy = true;
        self.bots.error = None;
        cx.notify();
        cx.spawn_in(window, async move |this, cx| {
            let reply =
                navigation::navigation_rpc(&connection, "bots.conversations.navigate", params)
                    .await;
            this.update_in(cx, |this, window, cx| {
                this.bots.busy = false;
                this.bots.opening_conversation = None;
                if this.bots.view_revision != revision || !connection.current(this) {
                    cx.notify();
                    return;
                }
                match reply {
                    Ok(Ok(value)) if value["selectionRequired"].as_bool() == Some(true) => {
                        this.select_bot(bot_id, None, cx);
                    }
                    Ok(Ok(value)) => {
                        let thread =
                            serde_json::from_value::<ThreadSummary>(value["thread"].clone());
                        if let Ok(thread) = thread {
                            let expected = value["conversation"]["id"].as_str();
                            if thread.runner_id.is_none()
                                && value["conversation"]["threadId"].as_str()
                                    == Some(thread.id.as_str())
                                && target.as_ref().is_none_or(|(conversation, id)| {
                                    Some(conversation.as_str()) == expected && id == &thread.id
                                })
                                && this.threads.get(&thread.id).is_some_and(|current| {
                                    current.runner_id.is_none()
                                        && current.moving.is_none()
                                        && current.bot_link == thread.bot_link
                                })
                                && thread.bot_link.as_ref().is_some_and(|link| {
                                    link.bot_id == bot_id
                                        && Some(link.conversation_id.as_str()) == expected
                                        && link.task_id.is_none()
                                        && link.group_id.is_none()
                                })
                            {
                                let id = thread.id.clone();
                                if let Some(bot) =
                                    this.bots.list.iter_mut().find(|item| item.id == bot_id)
                                {
                                    bot.current_conversation_id = expected.map(str::to_owned);
                                }
                                this.dismiss_bot_profile(false, cx);
                                this.open(id, window, cx);
                                return;
                            }
                        }
                        this.show_error(tr!("Could not open this Bot conversation.").into(), cx);
                        this.load_list(cx);
                    }
                    Ok(Err(error)) => this.show_error(error.message, cx),
                    Err(_) => {
                        this.show_error(tr!("Could not open this Bot conversation.").into(), cx)
                    }
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    pub(crate) fn open_bot_from_thread(
        &mut self,
        bot_id: String,
        thread_id: String,
        cx: &mut Context<Self>,
    ) {
        self.unfold_threads(cx);
        self.set_mode(SidebarMode::Bots, cx);
        self.select_bot(bot_id, Some(thread_id), cx);
    }

    fn load_bot(&mut self, id: String, cx: &mut Context<Self>) {
        self.cancel_bot_navigation();
        self.bots.busy = true;
        let client = self.client.clone();
        cx.notify();
        cx.spawn(async move |this, cx| {
            let result = call(
                client,
                "bots.get",
                json!({ "botId": id, "includeRosterMarks": true }),
            )
            .await;
            this.update(cx, |this, cx| {
                this.bots.busy = false;
                match result {
                    Ok(value) => {
                        match serde_json::from_value::<Details>(value) {
                            Ok(detail) => {
                                this.acknowledge_opened_bot(&detail.bot.id, cx);
                                if let Some(row) = this
                                    .bots
                                    .list
                                    .iter_mut()
                                    .find(|row| row.id == detail.bot.id)
                                {
                                    *row = detail.bot.clone();
                                } else if detail.bot.archived_at.is_none() {
                                    this.bots.list.push(detail.bot.clone());
                                }
                                if (this.bots.tab != Tab::Requests || this.bots.source.is_none())
                                    && !detail.conversations.iter().any(|row| {
                                        Some(&row.thread_id) == this.bots.source.as_ref()
                                    })
                                {
                                    this.bots.source = detail
                                        .conversations
                                        .first()
                                        .map(|row| row.thread_id.clone());
                                }
                                if let Some(scope) = this.bots.scope.as_mut().filter(|scope| {
                                    scope.kind == "bot" && scope.id == detail.bot.id
                                }) {
                                    scope.title.clone_from(&detail.bot.name);
                                    scope.archived = detail.bot.archived_at.is_some();
                                }
                                let review_settings_changed = this.bots.tab == Tab::Reviews
                                    && this.bots.detail.as_ref().is_some_and(|previous| {
                                        previous.bot.id == detail.bot.id
                                            && previous.bot.revision != detail.bot.revision
                                    });
                                this.bots.detail = Some(detail);
                                this.bots.error = None;
                                if this.bots.tab == Tab::Memory {
                                    this.load_bot_memory(false, cx);
                                } else if this.bots.tab == Tab::Reviews {
                                    if review_settings_changed {
                                        this.load_bot_reviews(cx);
                                    } else {
                                        this.sync_visible_bot_reviews(cx);
                                    }
                                } else if this.bots.tab == Tab::Requests {
                                    this.load_bot_requests(cx);
                                } else if this.bots.tab == Tab::Tasks {
                                    this.load_bot_tasks(false, cx);
                                }
                            }
                            Err(_) => {
                                this.bots.error =
                                    Some(tr!("Could not read this Bot’s settings.").into())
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

    fn load_bot_memory(&mut self, append: bool, cx: &mut Context<Self>) {
        if !append {
            self.bots.restore.close();
            self.bots.note_erasure = None;
        }
        let scoped = self.bots.scope.is_some();
        let erasure_scope = self
            .bots
            .scope
            .as_ref()
            .is_some_and(|scope| matches!(scope.kind.as_str(), "bot" | "group"));
        let catalog = !append
            && self
                .bots
                .detail
                .as_ref()
                .is_some_and(|detail| detail.capabilities.scoped_memory);
        let request = if let Some(scope) = &self.bots.scope {
            Some(json!({ "scope": scope.target() }))
        } else {
            self.bots
                .selected
                .as_ref()
                .zip(self.bots.source.as_ref())
                .map(|(bot_id, thread_id)| json!({ "botId": bot_id, "threadId": thread_id }))
        };
        if request.is_none() {
            self.bots.notes.clear();
            self.bots.changes.clear();
            self.bots.more = None;
            self.bots.memory_revision = None;
            if !catalog {
                return;
            }
        }
        if !append {
            self.bots.notes.clear();
            self.bots.changes.clear();
            self.bots.more = None;
            self.bots.memory_revision = None;
        }
        self.bots.busy = true;
        let before = if append { self.bots.more.clone() } else { None };
        let client = self.client.clone();
        cx.notify();
        cx.spawn(async move |this, cx| {
            let result = async {
                let scopes = if catalog {
                    Some(call(client.clone(), "bots.memory.scopes", json!({})).await?)
                } else {
                    None
                };
                let memory = if let Some(source) = request {
                    let mut history = source.clone();
                    if let Some(before) = before {
                        history["before"] = json!(before);
                    }
                    let read = if scoped {
                        "bots.memory.scope.read"
                    } else {
                        "bots.memory.read"
                    };
                    let recent = if scoped {
                        "bots.memory.scope.history"
                    } else {
                        "bots.memory.history"
                    };
                    let notes = call(client.clone(), read, source.clone()).await?;
                    let history = call(client.clone(), recent, history).await?;
                    let erasure = if erasure_scope {
                        call(client, "bots.memory.erasureStatus", source)
                            .await
                            .ok()
                            .and_then(|value| serde_json::from_value(value).ok())
                    } else {
                        None
                    };
                    Some((notes, history, erasure))
                } else {
                    None
                };
                Ok::<_, crate::RpcError>((scopes, memory))
            }
            .await;
            this.update(cx, |this, cx| {
                this.bots.busy = false;
                match result {
                    Ok((scopes, memory)) => {
                        if let Some(scopes) = scopes {
                            this.bots.scopes = serde_json::from_value(scopes["scopes"].clone())
                                .unwrap_or_default();
                        }
                        if let Some((notes, history, erasure)) = memory {
                            this.bots.notes =
                                serde_json::from_value(notes["notes"].clone()).unwrap_or_default();
                            this.bots.memory_revision =
                                notes["revision"].as_str().map(str::to_owned);
                            let rows: Vec<Change> =
                                serde_json::from_value(history["rows"].clone()).unwrap_or_default();
                            if !append {
                                this.bots.changes.clear();
                            }
                            this.bots.changes.extend(rows);
                            this.bots.more = history["more"].as_str().map(str::to_owned);
                            this.bots.note_erasure = erasure;
                        }
                        this.bots.error = None;
                    }
                    Err(error) => this.bots.error = Some(error.message),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }
    fn visible_request_source(&self) -> Option<RequestView> {
        let bots = &self.bots;
        if self.home_page() != Some(SidebarMode::Bots)
            || self.open_project().is_some()
            || !bots.available
            || bots.tab != Tab::Requests
            || bots.editor.is_some()
            || bots.profile_panel.active()
            || bots.show_teams
            || bots.show_schedules
            || bots.groups.visible
            || bots.workspace_move.visible
        {
            return None;
        }
        let source = bots.source.as_ref()?;
        let detail = bots.detail.as_ref()?;
        if bots.selected.as_ref() != Some(&detail.bot.id)
            || !detail
                .conversations
                .iter()
                .any(|row| &row.thread_id == source)
        {
            return None;
        }
        Some((
            source.clone(),
            bots.view_revision,
            self.client.connected_session()?,
        ))
    }

    fn bot_requests_busy(&self) -> bool {
        self.bots
            .request_operation
            .busy(self.visible_request_source().as_ref())
    }

    fn request_operation_is_current(&self, serial: u64) -> bool {
        self.bots
            .request_operation
            .is_current(serial, self.visible_request_source().as_ref())
    }

    fn finish_request_operation(&mut self, serial: u64) -> bool {
        let visible = self.visible_request_source();
        self.bots.request_operation.finish(serial, visible.as_ref())
    }

    fn load_bot_requests(&mut self, cx: &mut Context<Self>) {
        self.bots.requests.clear();
        self.bots.request_result = None;
        self.bots.request_view = self.visible_request_source();
        let Some(view) = self.bots.request_view.clone() else {
            cx.notify();
            return;
        };
        let client = self.client.clone();
        let serial = self.bots.request_operation.begin(view.clone());
        cx.notify();
        cx.spawn(async move |this, cx| {
            let result = call(client, "bots.requests.list", json!({ "threadId": view.0 })).await;
            this.update(cx, |this, cx| {
                if !this.finish_request_operation(serial) {
                    return;
                }
                match result {
                    Ok(value) => match serde_json::from_value(value["requests"].clone()) {
                        Ok(requests) => {
                            this.bots.requests = requests;
                            this.bots.error = None;
                        }
                        Err(_) => {
                            this.bots.error = Some(tr!("Could not read the Bot requests.").into())
                        }
                    },
                    Err(error) => this.bots.error = Some(error.message),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn load_bot_request_result(&mut self, id: String, cx: &mut Context<Self>) {
        if self.bots.busy || self.bot_requests_busy() {
            return;
        }
        let Some(view) = self
            .visible_request_source()
            .filter(|view| self.bots.request_view.as_ref() == Some(view))
        else {
            return;
        };
        let client = self.client.clone();
        let serial = self.bots.request_operation.begin(view.clone());
        self.bots.error = None;
        cx.notify();
        cx.spawn(async move |this, cx| {
            let result = call(
                client,
                "bots.requests.get",
                json!({ "threadId": view.0, "requestId": id }),
            )
            .await;
            this.update(cx, |this, cx| {
                if !this.finish_request_operation(serial) {
                    return;
                }
                match result {
                    Ok(value) => match serde_json::from_value(value["result"].clone()) {
                        Ok(result) => this.bots.request_result = Some((id, result)),
                        Err(_) => {
                            this.bots.error = Some(tr!("Could not read the request result.").into())
                        }
                    },
                    Err(error) => this.bots.error = Some(error.message),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn cancel_bot_request(
        &mut self,
        view: RequestView,
        id: String,
        revision: u64,
        cx: &mut Context<Self>,
    ) {
        if self.bots.busy
            || self.bot_requests_busy()
            || self.visible_request_source().as_ref() != Some(&view)
            || self.bots.request_view.as_ref() != Some(&view)
            || !self
                .bots
                .requests
                .iter()
                .any(|card| card.id == id && card.revision == revision)
        {
            return;
        }
        let serial = self.bots.request_operation.begin(view.clone());
        self.bots.error = None;
        if self
            .bots
            .request_result
            .as_ref()
            .is_some_and(|(selected, _)| selected == &id)
        {
            self.bots.request_result = None;
        }
        let client = self.client.clone();
        cx.notify();
        cx.spawn(async move |this, cx| {
            if client.connected_session() != Some(view.2) {
                this.update(cx, |this, _| this.finish_request_operation(serial))
                    .ok();
                return;
            }
            let reply = call(
                client.clone(),
                "bots.requests.cancel",
                json!({ "threadId": view.0, "requestId": id, "expectedRevision": revision }),
            )
            .await;
            if reply.is_ok() {
                this.update(cx, |this, cx| {
                    if this.finish_request_operation(serial) {
                        this.load_bot_requests(cx);
                    }
                })
                .ok();
                return;
            }

            // The write may have landed before its reply was lost. Never send it again.
            if !this
                .update(cx, |this, _| this.request_operation_is_current(serial))
                .unwrap_or(false)
                || client.connected_session() != Some(view.2)
            {
                this.update(cx, |this, _| this.finish_request_operation(serial))
                    .ok();
                return;
            }
            let saved = call(
                client,
                "bots.requests.get",
                json!({ "threadId": view.0, "requestId": id }),
            )
            .await
            .ok()
            .and_then(|mut value| {
                // The RPC can include a result, but reconciliation reads only the card.
                let row = value["row"].take();
                if row["sourceThreadId"].as_str()? != view.0 {
                    return None;
                }
                let saved = serde_json::from_value::<RequestCard>(row).ok()?;
                (saved.id == id && saved.revision >= revision).then_some(saved)
            });
            this.update(cx, |this, cx| {
                if !this.finish_request_operation(serial) {
                    return;
                }
                let original = this
                    .bots
                    .requests
                    .iter_mut()
                    .find(|card| card.id == id && card.revision == revision);
                let confirmed = saved.zip(original).is_some_and(|(saved, card)| {
                    let confirmed = saved.state.status == "cancelled" && saved.revision > revision;
                    if saved.state.status != "cancelled" || confirmed {
                        *card = saved;
                    }
                    confirmed
                });
                if !confirmed {
                    this.bots.error = Some(
                        tr!("Could not confirm the request was cancelled. Refresh requests to check.")
                            .into(),
                    );
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn visible_review_target(&self) -> Option<ReviewTarget> {
        let bots = &self.bots;
        if self.home_page() != Some(SidebarMode::Bots)
            || self.open_project().is_some()
            || !bots.available
            || bots.tab != Tab::Reviews
            || bots.profile_panel.active()
            || (bots.show_teams && bots.teams_available)
            || (bots.show_schedules && bots.schedules_available)
            || (bots.groups.visible && bots.groups.available)
            || (bots.workspace_move.visible && bots.workspace_move.available)
            || matches!(
                bots.editor.as_ref().map(|editor| &editor.kind),
                Some(Edit::New)
            )
        {
            return None;
        }
        let detail = bots.detail.as_ref()?;
        let thread_id = bots.source.as_ref()?;
        (bots.selected.as_ref() == Some(&detail.bot.id)
            && detail.capabilities.reviews
            && detail
                .conversations
                .iter()
                .any(|row| &row.thread_id == thread_id))
        .then(|| ReviewTarget {
            bot_id: detail.bot.id.clone(),
            thread_id: thread_id.clone(),
        })
    }

    fn visible_review_view(&self) -> Option<ReviewView> {
        if !self.connected() {
            return None;
        }
        Some(ReviewView {
            target: self.visible_review_target()?,
            page: self.bots.view_revision,
            session: self.client.connected_session()?,
        })
    }

    pub(crate) fn sync_visible_bot_reviews(&mut self, cx: &mut Context<Self>) {
        let view = self.visible_review_view();
        self.bots.review_refresh.observe(view);
        self.start_bot_reviews_read(cx);
    }

    pub(crate) fn bot_reviews_updated(&mut self, params: Value, cx: &mut Context<Self>) {
        let Ok(target) = serde_json::from_value::<ReviewTarget>(params) else {
            return;
        };
        let view = self.visible_review_view();
        if view.as_ref().is_none_or(|view| view.target != target) {
            return;
        }
        self.bots.review_refresh.observe(view);
        self.bots.review_refresh.note(&target);
        self.start_bot_reviews_read(cx);
        cx.notify();
    }

    fn load_bot_reviews(&mut self, cx: &mut Context<Self>) {
        let view = self.visible_review_view();
        if let Some(view) = view {
            let target = view.target.clone();
            self.bots.review_refresh.observe(Some(view));
            self.bots.review_refresh.note(&target);
        } else {
            self.bots.review_refresh.observe(None);
        }
        self.start_bot_reviews_read(cx);
        cx.notify();
    }

    fn start_bot_reviews_read(&mut self, cx: &mut Context<Self>) {
        let Some((read, view)) = self.bots.review_refresh.start() else {
            return;
        };
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            let target = view.target;
            let result = call(
                client,
                "bots.reviews.list",
                json!({ "botId": target.bot_id, "threadId": target.thread_id }),
            )
            .await;
            this.update(cx, |this, cx| {
                let current = this.visible_review_view();
                let refresh = &mut this.bots.review_refresh;
                refresh.observe(current);
                if refresh.settle(read) {
                    // A failed or malformed reply is not an empty list. Keep the
                    // last good list and never touch the approval draft here.
                    match result {
                        Ok(value) => match serde_json::from_value::<ReviewList>(value) {
                            Ok(list) => {
                                this.bots.review_list = Some((target, list));
                                refresh.error = None;
                            }
                            Err(_) => {
                                refresh.error =
                                    Some(tr!("Could not read the Bot memory reviews.").into())
                            }
                        },
                        Err(error) => refresh.error = Some(error.message),
                    }
                }
                this.start_bot_reviews_read(cx);
                cx.notify();
            })
            .ok();
        })
        .detach();
    }
}

fn bot_button(id: impl Into<ElementId>, label: impl Into<SharedString>, busy: bool) -> Button {
    let label = label.into();
    Button::new(id)
        .small()
        .label(label.clone())
        .tooltip(label)
        .disabled(busy)
}

// The original BotRow shows a blocking card before running or past text.
fn bot_row_preview(thread: Option<&ThreadSummary>) -> (Option<&str>, bool) {
    let Some(thread) = thread else {
        return (None, false);
    };
    match thread.bot_foreground_prompt.as_deref() {
        Some("approval") => (Some(tr!("Waiting for your approval")), true),
        Some("question") => (Some(tr!("Waiting for your answer")), true),
        _ if matches!(thread.status.as_str(), "running" | "starting") => {
            (Some(tr!("Working")), false)
        }
        _ => (
            (!thread.preview.is_empty()).then_some(thread.preview.as_str()),
            false,
        ),
    }
}

impl Threadbear {
    pub(crate) fn render_bots_list(&mut self, cx: &mut Context<Self>) -> AnyElement {
        let disabled = self.bots.busy || self.bots.navigation.busy() || self.bots.editor.is_some();
        let mut list = v_flex()
            .id("bots-list")
            .size_full()
            .overflow_y_scroll()
            .gap(px(6.))
            .p(px(12.));
        list = list.child(
            div()
                .text_size(px(17.))
                .font_weight(FontWeight::SEMIBOLD)
                .child(tr!("Bots")),
        );
        if self.bots.available {
            list = list.child(
                bot_button("new-bot", tr!("New Bot"), disabled)
                    .primary()
                    .on_click(cx.listener(|this, _, window, cx| {
                        this.bots.show_teams = false;
                        this.bots.show_schedules = false;
                        this.bots.groups.visible = false;
                        this.bots.workspace_move.visible = false;
                        if cfg!(target_os = "macos")
                            && this.bots.profile_panel.creation_available
                            && crate::web_runtime::dump(cx)["state"] == "ready"
                        {
                            this.open_original_creation(cx);
                        } else {
                            this.edit_bot(Edit::New, String::new(), window, cx);
                        }
                    })),
            );
        }
        if self.bots.teams_available {
            list = list.child(
                bot_button("bot-teams", tr!("Teams"), disabled)
                    .when(self.bots.show_teams, |button| button.primary())
                    .on_click(cx.listener(|this, _, _, cx| this.open_bot_teams(cx))),
            );
        }
        if self.bots.groups.available {
            list = list.child(
                bot_button("bot-groups", "Groups", disabled)
                    .when(self.bots.groups.visible, |button| button.primary())
                    .on_click(cx.listener(|this, _, window, cx| this.open_bot_groups(window, cx))),
            );
        }
        if self.bots.schedules_available {
            list = list.child(
                bot_button("bot-schedules", "Bot schedules", disabled)
                    .when(self.bots.show_schedules, |button| button.primary())
                    .on_click(cx.listener(|this, _, _, cx| this.open_bot_schedules(cx))),
            );
        }
        if self.bots.workspace_move.available {
            list = list.child(
                bot_button("move-bot-workspace", tr!("Move Bot workspace"), disabled)
                    .when(self.bots.workspace_move.visible, |button| button.primary())
                    .on_click(cx.listener(|this, _, _, cx| this.open_workspace_move(cx))),
            );
        }
        let mut by_bot = std::collections::HashMap::<&str, Vec<&ThreadSummary>>::new();
        for thread in self.threads.values() {
            if thread.runner_id.is_some() || thread.moving.is_some() || thread.is_archived() {
                continue;
            }
            if let Some(link) = thread
                .bot_link
                .as_ref()
                .filter(|link| link.task_id.is_none() && link.group_id.is_none())
            {
                by_bot.entry(&link.bot_id).or_default().push(thread);
            }
        }
        for bot in &self.bots.list {
            let id = bot.id.clone();
            let current = self.bot_roster_thread(
                bot,
                by_bot
                    .get(id.as_str())
                    .map(Vec::as_slice)
                    .unwrap_or_default(),
            );
            let active = self.home_page().is_none()
                && self
                    .open_thread()
                    .is_some_and(|thread| current.is_some_and(|row| row.id == thread.id));
            let selected = active
                || self.home_page() == Some(SidebarMode::Bots)
                    && self.bots.selected.as_ref() == Some(&id);
            let name = if bot.archived_at.is_some() {
                format!("{} · Archived", bot.name)
            } else {
                bot.name.clone()
            };
            let (mut preview, waiting) = bot_row_preview(current);
            if self.bots.opening_conversation.as_ref() == Some(&id)
                || self.bots.navigation.waiting_for(&id, None)
            {
                preview = Some(tr!("Waiting for the Runner…"));
            }
            let mut label = match preview.filter(|value| !value.is_empty()) {
                Some(preview) => format!("{name}, {preview}"),
                None => name.clone(),
            };
            let unread = !active && current.is_some_and(|row| waiting || row.unread());
            if unread && !waiting {
                label.push_str(", ");
                label.push_str(tr!("Unread activity"));
            }
            let target = id.clone();
            let row = Button::new(SharedString::from(format!("bot-{id}")))
                .small()
                .min_h(px(54.))
                .ghost()
                .selected(selected)
                .tooltip(name.clone())
                .accessibility_label(label)
                .disabled(disabled || self.bots.navigation.confirming(&id))
                .child(
                    h_flex()
                        .w_full()
                        .gap(px(8.))
                        .min_w_0()
                        .children(marks::roster_picture(bot, cx.theme().mode.is_dark()))
                        .child(
                            v_flex()
                                .flex_1()
                                .min_w_0()
                                .child(div().text_size(px(14.)).text_ellipsis().child(name))
                                .children(preview.map(|value| {
                                    div()
                                        .text_size(px(13.))
                                        .text_ellipsis()
                                        .text_color(if waiting {
                                            style::status_warning(cx)
                                        } else {
                                            style::secondary_text(cx)
                                        })
                                        .child(value.to_owned())
                                })),
                        )
                        .children(unread.then(|| {
                            div()
                                .size(px(8.))
                                .flex_none()
                                .rounded_full()
                                .bg(if waiting {
                                    style::status_warning(cx)
                                } else {
                                    style::accent(cx)
                                })
                        })),
                )
                .on_click(cx.listener(move |this, _, window, cx| {
                    this.navigate_bot_conversation(target.clone(), None, window, cx)
                }));
            list = list.child(self.bot_roster_row(row, bot, disabled, cx));
        }
        list.into_any_element()
    }

    fn bot_roster_thread<'a>(
        &self,
        bot: &Profile,
        eligible: &[&'a ThreadSummary],
    ) -> Option<&'a ThreadSummary> {
        let mut eligible = eligible.iter().copied();
        if let Some(active) = self.open_thread() {
            if let Some(row) = eligible.clone().find(|thread| thread.id == active.id) {
                return Some(row);
            }
        }
        if let Some(id) = &bot.current_conversation_id {
            if let Some(row) = eligible.clone().find(|thread| {
                thread
                    .bot_link
                    .as_ref()
                    .is_some_and(|link| &link.conversation_id == id)
            }) {
                return Some(row);
            }
        }
        let row = eligible.next()?;
        eligible.next().is_none().then_some(row)
    }

    pub(crate) fn render_bots_page(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        if let Some(panel) = self.render_selected_schedules(window, cx) {
            self.bots.review_refresh.observe(None);
            return panel;
        }
        if self.bots.profile_panel.active() {
            if self.bots.show_schedules
                || self.bots.show_teams
                || self.bots.workspace_move.visible
                || self.bots.editor.is_some()
                || !self.bots.available
                || self
                    .bots
                    .profile_panel
                    .disconnected(self.client.connected_session())
                || if let Some(group) = self.bots.profile_panel.group_settings() {
                    !self.bots.profile_panel.group_settings_available
                        || !self.original_group_memory_selected(group)
                } else if let Some(group) = self.bots.profile_panel.group_memory() {
                    !self.bots.profile_panel.group_memory_available
                        || !self.original_group_memory_selected(group)
                } else if self.bots.profile_panel.creating() {
                    self.bots.groups.visible || !self.bots.profile_panel.creation_available
                } else {
                    self.bots.groups.visible
                        || !self.bots.profile_panel.available
                        || self.bots.tab != Tab::Settings
                }
            {
                self.dismiss_bot_profile(false, cx);
            } else {
                self.bots.review_refresh.observe(None);
                return self.render_original_profile(window, cx);
            }
        }
        // This also catches back/forward and returning from another Bot page.
        self.sync_visible_bot_reviews(cx);
        let mut page = v_flex()
            .id("bots-page")
            .size_full()
            .overflow_y_scroll()
            .p(px(24.))
            .gap(px(16.));
        if let Some(error) = &self.bots.error {
            page = page.child(div().text_color(cx.theme().danger).child(error.clone()));
        }
        if self.bots.busy || self.bots.navigation.busy() || self.bot_requests_busy() {
            page = page.child(
                div()
                    .text_color(style::secondary_text(cx))
                    .child(tr!("Waiting for the Runner…")),
            );
        }
        if !self.bots.available {
            return page
                .child(self.bots.reason.clone().unwrap_or_else(|| {
                    tr!("Checking whether Bots are available on this Runner…").into()
                }))
                .into_any_element();
        }
        if self.bots.workspace_move.visible && self.bots.workspace_move.available {
            return page
                .child(self.render_workspace_move(cx))
                .into_any_element();
        }
        if self.bots.show_schedules && self.bots.schedules_available {
            return page.child(self.render_bot_schedules(cx)).into_any_element();
        }
        if self.bots.groups.visible && self.bots.groups.available {
            return page.child(self.render_bot_groups(cx)).into_any_element();
        }
        if self.bots.show_teams && self.bots.teams_available {
            return page.child(self.render_bot_teams(cx)).into_any_element();
        }
        let editor = self.bots.editor.as_ref();
        if let Some(editor) = editor.filter(|editor| matches!(editor.kind, Edit::New)) {
            return page
                .child(self.render_bot_editor(editor, cx))
                .into_any_element();
        }
        let Some(detail) = &self.bots.detail else {
            let prompt = if self.bots.list.is_empty() {
                tr!("Create a Bot to give your conversations shared settings and notes.")
            } else {
                tr!("Select a Bot to open its conversations, memory and settings.")
            };
            return page.child(prompt).into_any_element();
        };
        page = page
            .child(
                div()
                    .text_size(px(24.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(detail.bot.name.clone()),
            )
            .when(detail.bot.archived_at.is_some(), |page| {
                page.child(
                    div()
                        .text_color(style::secondary_text(cx))
                        .child(tr!("Archived")),
                )
            })
            .child(self.render_bot_tabs(&detail.capabilities, cx));
        if let Some(editor) = editor {
            page = page.child(self.render_bot_editor(editor, cx));
        } else {
            page = page.child(match self.bots.tab {
                Tab::Conversations => self.render_bot_conversations(detail, cx),
                Tab::Memory => self.render_bot_memory(detail, cx),
                Tab::Reviews => self.render_bot_reviews(detail, cx),
                Tab::Requests => self.render_bot_requests(detail, cx),
                Tab::Tasks => self.render_bot_tasks(detail, cx),
                Tab::Settings => self.render_bot_settings(detail, cx),
            });
        }
        page.into_any_element()
    }

    fn render_bot_tabs(&self, capabilities: &Capabilities, cx: &mut Context<Self>) -> AnyElement {
        let disabled = self.bots.busy
            || self.bots.navigation.busy()
            || self.bots.editor.is_some()
            || self.bot_requests_busy();
        h_flex()
            .gap(px(8.))
            .flex_wrap()
            .children(
                [
                    (
                        Tab::Conversations,
                        "bot-tab-conversations",
                        tr!("Conversations"),
                    ),
                    (Tab::Memory, "bot-tab-memory", tr!("Memory")),
                    (Tab::Reviews, "bot-tab-reviews", tr!("Memory review")),
                    (Tab::Requests, "bot-tab-requests", tr!("Requests")),
                    (Tab::Tasks, "bot-tab-tasks", tr!("Background tasks")),
                    (Tab::Settings, "bot-tab-settings", tr!("Settings")),
                ]
                .into_iter()
                .filter(|(tab, _, _)| match tab {
                    Tab::Reviews => capabilities.reviews,
                    Tab::Requests => capabilities.requests,
                    Tab::Tasks => self.bots.tasks_available,
                    _ => true,
                })
                .map(|(tab, id, label)| {
                    bot_button(id, label, disabled)
                        .when(self.bots.tab == tab, |button| button.primary())
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.bots.tab = tab;
                            this.bots.error = None;
                            if tab == Tab::Memory {
                                this.load_bot_memory(false, cx);
                            } else if tab == Tab::Requests {
                                this.load_bot_requests(cx);
                            } else if tab == Tab::Tasks {
                                this.load_bot_tasks(false, cx);
                            }
                            this.sync_visible_bot_reviews(cx);
                            cx.notify();
                        }))
                }),
            )
            .into_any_element()
    }

    fn render_bot_requests(&self, detail: &Details, cx: &mut Context<Self>) -> AnyElement {
        let busy = self.bots.busy || self.bot_requests_busy();
        let mut page = v_flex().gap(px(12.)).max_w(px(680.));
        if detail.conversations.is_empty() {
            return page
                .child(tr!("Start a conversation to see its requests."))
                .into_any_element();
        }
        page = page.child(h_flex().gap(px(6.)).flex_wrap().children(
            detail.conversations.iter().enumerate().map(|(index, row)| {
                let id = row.thread_id.clone();
                let selected = self.bots.source.as_ref() == Some(&id);
                let title = self.bot_conversation_title(index, &id, &detail.bot.name);
                bot_button(
                    SharedString::from(format!("bot-request-source-{id}")),
                    title,
                    busy,
                )
                .when(selected, |button| button.primary())
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.bots.source = Some(id.clone());
                    this.load_bot_requests(cx);
                }))
            }),
        ));
        if self.bots.source.as_ref().is_some_and(|source| {
            !detail
                .conversations
                .iter()
                .any(|row| &row.thread_id == source)
        }) {
            return page
                .child(tr!("The original request conversation is unavailable."))
                .into_any_element();
        }
        page = page.child(
            bot_button("bot-refresh-requests", tr!("Refresh requests"), busy)
                .loading(busy)
                .on_click(cx.listener(|this, _, _, cx| this.load_bot_requests(cx))),
        );
        let Some(view) = self
            .visible_request_source()
            .filter(|view| self.bots.request_view.as_ref() == Some(view))
        else {
            return page.into_any_element();
        };
        if self.bots.requests.is_empty() && !busy {
            page = page.child(tr!("No requests from this conversation yet."));
        }
        for request in self.bots.requests.iter().rev() {
            page = page.child(self.render_bot_request_card(request, &view, busy, cx));
        }
        page.into_any_element()
    }

    fn render_bot_request_card(
        &self,
        request: &RequestCard,
        view: &RequestView,
        busy: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let id = &request.id;
        let status = request.state.status.as_str();
        let name = self
            .bots
            .list
            .iter()
            .find(|bot| bot.id == request.target_bot_id)
            .map_or(tr!("Recipient Bot"), |bot| bot.name.as_str());
        let target = request.target_thread_id.clone();
        let payload = json!({ "threadId": self.bots.source, "requestId": id, "expectedRevision": request.revision });
        let presentation = if request.when == "now" {
            tr!("Joined a running turn")
        } else {
            tr!("Queued for the conversation")
        };
        let mut row = v_flex()
            .gap(px(7.))
            .p(px(10.))
            .rounded(px(8.))
            .bg(style::primary_opacity(cx, 0.04))
            .child(
                div()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(format!("{name} · {}", request.state.label())),
            )
            .child(
                div()
                    .text_color(style::secondary_text(cx))
                    .child(presentation),
            );
        if let Some(reason) = &request.state.reason {
            row = row.child(
                div()
                    .text_color(style::secondary_text(cx))
                    .child(reason.clone()),
            );
        }
        row = row.child(
            bot_button(
                SharedString::from(format!("bot-request-recipient-{id}")),
                tr!("Open recipient"),
                busy || !self.threads.contains_key(&target),
            )
            .on_click(cx.listener(move |this, _, window, cx| {
                this.open_thread_from_page(target.clone(), window, cx)
            })),
        );
        if matches!(
            status,
            "admitted" | "queued" | "running" | "returning" | "uncertain"
        ) {
            let (view, request_id, revision) = (view.clone(), id.clone(), request.revision);
            row = row.child(
                bot_button(
                    SharedString::from(format!("bot-request-cancel-{id}")),
                    tr!("Cancel request"),
                    busy,
                )
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.cancel_bot_request(view.clone(), request_id.clone(), revision, cx)
                })),
            );
        }
        if self.bots.request_abandonment
            && request.parent_request_id.is_some()
            && matches!(status, "admitted" | "queued" | "running")
        {
            let params = payload.clone();
            row = row.child(
                bot_button(
                    SharedString::from(format!("bot-request-abandon-{id}")),
                    tr!("Give up waiting"),
                    busy,
                )
                .on_click(cx.listener(move |this, _, window, cx| {
                    this.bot_write(
                        "bots.requests.abandon",
                        params.clone(),
                        After::Requests,
                        window,
                        cx,
                    )
                })),
            );
        }
        if matches!(status, "returning" | "uncertain") {
            row = row.child(
                bot_button(
                    SharedString::from(format!("bot-request-check-{id}")),
                    tr!("Check delivery"),
                    busy,
                )
                .on_click(cx.listener(move |this, _, window, cx| {
                    this.bot_write(
                        "bots.requests.retry",
                        payload.clone(),
                        After::Requests,
                        window,
                        cx,
                    )
                })),
            );
        }
        if matches!(status, "failed" | "cancelled" | "uncertain") || request.state.failed {
            let request_id = id.clone();
            let revision = request.revision;
            row = row.child(
                bot_button(
                    SharedString::from(format!("bot-request-rerun-{id}")),
                    tr!("Start another run"),
                    busy,
                )
                .on_click(cx.listener(move |this, _, window, cx| {
                    this.edit_bot(
                        Edit::RequestRerun(request_id.clone(), revision),
                        String::new(),
                        window,
                        cx,
                    )
                })),
            );
        }
        if request.state.has_result() {
            if let Some((_, result)) = self
                .bots
                .request_result
                .as_ref()
                .filter(|(selected, _)| selected == id)
            {
                row = row.child(
                    div()
                        .id("bot-request-result")
                        .test_support()
                        .a11y_role(gpui_kit::Role::GenericContainer)
                        .aria_label(result.text.clone())
                        .child(result.text.clone()),
                );
                if !result.whole {
                    row = row.child(
                        div()
                            .text_color(style::secondary_text(cx))
                            .child(tr!("The full result is unavailable.")),
                    );
                }
            } else {
                let reply = id.clone();
                row = row.child(
                    bot_button(
                        SharedString::from(format!("bot-request-result-{id}")),
                        tr!("Read result"),
                        busy,
                    )
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.load_bot_request_result(reply.clone(), cx)
                    })),
                );
            }
        }
        row.into_any_element()
    }

    fn render_bot_editor(&self, editor: &Editor, cx: &mut Context<Self>) -> AnyElement {
        let busy = self.bots.busy;
        let review_unavailable = matches!(&editor.kind, Edit::Review(target, ..)
            if !self.visible_review_view().is_some_and(|view| view.target == *target));
        v_flex()
            .id("bot-edit-form")
            .max_w(px(580.))
            .gap(px(10.))
            .child(
                div()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(editor.kind.label()),
            )
            .child(Textarea::new(&editor.field))
            .child(
                h_flex()
                    .gap(px(8.))
                    .child(
                        bot_button("bot-editor-save", tr!("Save"), busy || review_unavailable)
                            .primary()
                            .loading(busy)
                            .on_click(
                                cx.listener(|this, _, window, cx| this.save_bot_editor(window, cx)),
                            ),
                    )
                    .child(
                        bot_button("bot-editor-cancel", tr!("Cancel"), busy).on_click(cx.listener(
                            |this, _, _, cx| {
                                this.bots.editor = None;
                                this.bots.error = None;
                                cx.notify();
                            },
                        )),
                    ),
            )
            .into_any_element()
    }

    fn render_bot_conversations(&self, detail: &Details, cx: &mut Context<Self>) -> AnyElement {
        let bot_id = detail.bot.id.clone();
        let busy = self.bots.busy || self.bots.navigation.busy();
        let mut list = v_flex().gap(px(10.)).max_w(px(640.));
        if detail.bot.archived_at.is_none() && self.bots.schedules_available {
            let target = json!({ "kind": "newConversation", "botId": bot_id });
            let label = format!("New conversation with {}", detail.bot.name);
            list = list.child(
                bot_button(
                    "schedule-new-bot-conversation",
                    "Schedule a new conversation",
                    busy,
                )
                .on_click(cx.listener(move |this, _, window, cx| {
                    this.edit_bot_schedule(target.clone(), label.clone(), None, window, cx)
                })),
            );
        }
        if detail.bot.archived_at.is_none() {
            let create_bot_id = bot_id.clone();
            list = list.child(
                bot_button("bot-new-conversation", tr!("New conversation"), busy)
                    .primary()
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.new_bot_conversation(create_bot_id.clone(), window, cx)
                    })),
            );
        }
        if self.bots.roster.available
            && detail.bot.archived_at.is_none()
            && detail.bot.privacy.is_none()
        {
            list = list.child(self.render_attachment(&detail.bot, cx));
        }
        for (index, row) in detail.conversations.iter().enumerate().rev() {
            let title = self.bot_conversation_title(index, &row.thread_id, &detail.bot.name);
            let thread = row.thread_id.clone();
            let conversation = row.id.clone();
            let owning_bot = bot_id.clone();
            let source = thread.clone();
            let worker_source = thread.clone();
            let history_source = thread.clone();
            let missing = !self.threads.contains_key(&thread);
            let can_resolve = self.bot_navigation_confirmation() && conversation.is_some();
            let scheduled = row
                .id
                .as_ref()
                .filter(|_| {
                    !missing && self.bots.schedules_available && detail.bot.archived_at.is_none()
                })
                .map(|conversation| schedules::ScheduleTarget::Conversation {
                    bot_id: bot_id.clone(),
                    conversation_id: conversation.clone(),
                    thread_id: thread.clone(),
                })
                .filter(|target| target.visible(self));
            let schedule_title = title.clone();
            let worker = self.bots.workers_available
                && !missing
                && detail.bot.privacy.is_none()
                && detail.bot.archived_at.is_none();
            list = list.child(
                h_flex()
                    .gap(px(8.))
                    .flex_wrap()
                    .child(
                        bot_button(
                            SharedString::from(format!("bot-conversation-{thread}")),
                            title,
                            busy || (missing && !can_resolve)
                                || self.bots.navigation.confirming(&bot_id)
                                || (conversation.is_none() && self.bot_navigation_confirmation()),
                        )
                        .loading(self.bots.navigation.waiting_for(&bot_id, Some(&thread)))
                        .on_click(cx.listener(
                            move |this, _, window, cx| {
                                if let Some(conversation) = &conversation {
                                    this.navigate_bot_conversation(
                                        owning_bot.clone(),
                                        Some((conversation.clone(), thread.clone())),
                                        window,
                                        cx,
                                    );
                                } else if !this.bot_navigation_confirmation() {
                                    this.open_thread_from_page(thread.clone(), window, cx);
                                }
                            },
                        )),
                    )
                    .child(
                        bot_button(
                            SharedString::from(format!("bot-notes-from-{source}")),
                            tr!("Notes"),
                            missing || busy,
                        )
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.bots.tab = Tab::Memory;
                            this.bots.source = Some(source.clone());
                            this.bots.scope = None;
                            this.load_bot_memory(false, cx);
                        })),
                    )
                    .children(worker.then(|| {
                        bot_button(
                            SharedString::from(format!("bot-worker-{index}")),
                            tr!("Run on another Runner"),
                            busy,
                        )
                        .on_click(cx.listener(
                            move |this, _, window, cx| {
                                this.bot_write(
                                    "bots.workers.targets",
                                    json!({ "threadId": worker_source }),
                                    After::WorkerChoices(worker_source.clone()),
                                    window,
                                    cx,
                                );
                            },
                        ))
                    }))
                    .children(worker.then(|| {
                        bot_button(
                            SharedString::from(format!("bot-worker-history-{index}")),
                            tr!("Worker requests"),
                            busy,
                        )
                        .on_click(cx.listener(
                            move |this, _, window, cx| {
                                this.load_bot_worker_history(history_source.clone(), window, cx);
                            },
                        ))
                    }))
                    .children(scheduled.map(|target| {
                        bot_button(
                            SharedString::from(format!("schedule-bot-conversation-{index}")),
                            tr!("Scheduled Tasks"),
                            busy,
                        )
                        .on_click(cx.listener(
                            move |this, _, window, cx| {
                                this.open_selected_schedules(
                                    target.clone(),
                                    schedule_title.clone(),
                                    window,
                                    cx,
                                );
                            },
                        ))
                    })),
            );
        }
        if let Some((source, runners)) = self.bots.worker_choices.as_ref().filter(|(source, _)| {
            detail
                .conversations
                .iter()
                .any(|row| &row.thread_id == source)
        }) {
            list = list.child(tr!("Choose a Runner"));
            for runner in runners {
                let source = source.clone();
                let target = runner.id.clone();
                list = list.child(
                    bot_button(
                        SharedString::from(format!("bot-worker-target-{target}")),
                        runner.name.clone(),
                        busy,
                    )
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.edit_bot(
                            Edit::Worker(source.clone(), target.clone()),
                            String::new(),
                            window,
                            cx,
                        );
                    })),
                );
            }
        }
        if let Some((_, requests)) = self.bots.worker_history.as_ref().filter(|(source, _)| {
            detail
                .conversations
                .iter()
                .any(|row| &row.thread_id == source)
        }) {
            if requests.is_empty() {
                list = list.child(tr!("No worker requests for this conversation."));
            }
            for request in requests {
                let state = match request.state {
                    BotWorkerState::Queued => tr!("Queued"),
                    BotWorkerState::Running => tr!("Running"),
                    BotWorkerState::Done => tr!("Finished"),
                    BotWorkerState::Expired => tr!("Expired"),
                    BotWorkerState::Unknown => tr!("Status unavailable"),
                };
                let mut row = h_flex()
                    .gap(px(8.))
                    .child(self.runner_name_of(&request.target_runner_id))
                    .child(state);
                if let Some(result) = &request.result {
                    let thread = result.thread_id.clone();
                    row = row.child(
                        bot_button(
                            SharedString::from(format!("bot-worker-open-{}", request.request_id)),
                            tr!("Open worker Thread"),
                            busy,
                        )
                        .on_click(cx.listener(
                            move |this, _, window, cx| {
                                this.open_thread_from_page(thread.clone(), window, cx);
                            },
                        )),
                    );
                }
                list = list.child(row);
            }
        }
        list.into_any_element()
    }

    fn bot_conversation_title(&self, index: usize, id: &str, bot_name: &str) -> String {
        self.threads
            .get(id)
            .filter(|thread| !thread.title.is_empty() && thread.title != bot_name)
            .map_or_else(
                || format!("Conversation {}", index + 1),
                |thread| thread.title.clone(),
            )
    }

    fn render_bot_settings(&self, detail: &Details, cx: &mut Context<Self>) -> AnyElement {
        let bot = &detail.bot;
        let disabled = self.bots.busy || bot.archived_at.is_some();
        let fields = [
            ("bot-edit-name", Edit::Name, &bot.name),
            ("bot-edit-role", Edit::Role, &bot.role),
            (
                "bot-edit-instructions",
                Edit::Instructions,
                &bot.instructions,
            ),
        ];
        let mut section = v_flex().gap(px(14.)).max_w(px(620.));
        if self.bots.profile_panel.available && bot.archived_at.is_none() {
            section = section.child(
                bot_button("bot-open-profile", tr!("Open profile editor"), disabled)
                    .on_click(cx.listener(|this, _, _, cx| this.open_original_profile(cx))),
            );
        }
        for (id, edit, text) in fields {
            let before = text.clone();
            let label = edit.label();
            section = section.child(
                v_flex()
                    .gap(px(4.))
                    .child(div().font_weight(FontWeight::SEMIBOLD).child(label))
                    .child(div().child(if text.is_empty() {
                        tr!("None").into()
                    } else {
                        text.clone()
                    }))
                    .child(
                        bot_button(id, format!("Edit {}", label.to_lowercase()), disabled)
                            .on_click(cx.listener(move |this, _, window, cx| {
                                this.edit_bot(edit.clone(), before.clone(), window, cx)
                            })),
                    ),
            );
        }
        section = section.child(self.render_bot_model(bot, disabled, cx));
        if self.bots.teams_available {
            section = section.child(self.render_bot_permission_limit(bot, disabled, cx));
        }
        if let Some(privacy) = &bot.privacy {
            let title = if privacy.moving.is_some() {
                tr!("Moving to a private work folder")
            } else {
                tr!("Private work folder")
            };
            section = section.child(
                v_flex()
                    .gap(px(4.))
                    .child(div().font_weight(FontWeight::SEMIBOLD).child(title))
                    .child(div().child(privacy.folder.clone())),
            );
            if privacy.moving.is_some() {
                let retry = json!({ "botId": bot.id, "expectedRevision": bot.revision, "folder": privacy.folder, "operationId": privacy.operation_id });
                section = section.child(
                    bot_button(
                        "bot-retry-privacy",
                        tr!("Retry making private"),
                        self.bots.busy,
                    )
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.bot_write(
                            "bots.settings.privacy",
                            retry.clone(),
                            After::Profile,
                            window,
                            cx,
                        )
                    })),
                );
            }
        } else if detail.capabilities.privacy {
            if !detail.conversations.is_empty() {
                section = section.child(div().text_color(style::secondary_text(cx))
                    .child(tr!("Stop the Bot’s conversations first. Making them private withdraws their copies from sync.")));
            }
            section = section.child(
                bot_button("bot-make-private", tr!("Set private work folder"), disabled).on_click(
                    cx.listener(|this, _, window, cx| {
                        this.edit_bot(Edit::Privacy, String::new(), window, cx)
                    }),
                ),
            );
        }
        let (id, revision) = (bot.id.clone(), bot.revision);
        if bot.archived_at.is_none() {
            section = section.child(
                bot_button("bot-archive", tr!("Archive Bot"), disabled).on_click(cx.listener(
                    move |this, _, window, cx| {
                        this.bot_write(
                            "bots.archive",
                            json!({ "botId": id, "expectedRevision": revision }),
                            After::Profile,
                            window,
                            cx,
                        );
                    },
                )),
            );
        }
        section.into_any_element()
    }

    fn render_bot_model(
        &self,
        bot: &Profile,
        disabled: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let label = bot.model_binding.as_ref().map_or_else(
            || tr!("Runner defaults").to_owned(),
            |binding| {
                let title = self
                    .logins
                    .account(&binding.account_id)
                    .map_or(binding.account_id.as_str(), |account| {
                        account.title.as_str()
                    });
                format!("{} · {title}", binding.model)
            },
        );
        let mut section = v_flex()
            .gap(px(4.))
            .child(
                div()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(tr!("Model for new conversations")),
            )
            .child(div().child(label));
        if let Some(source) = self
            .bots
            .source
            .as_ref()
            .filter(|source| self.threads.contains_key(*source))
        {
            let params =
                json!({ "botId": bot.id, "expectedRevision": bot.revision, "threadId": source });
            section = section.child(
                bot_button(
                    "bot-use-conversation-model",
                    tr!("Use this conversation’s model"),
                    disabled,
                )
                .on_click(cx.listener(move |this, _, window, cx| {
                    this.bot_write(
                        "bots.settings.conversationModel",
                        params.clone(),
                        After::Profile,
                        window,
                        cx,
                    )
                })),
            );
        }
        if bot.model_binding.is_some() {
            let params =
                json!({ "botId": bot.id, "expectedRevision": bot.revision, "threadId": null });
            section = section.child(
                bot_button("bot-reset-model", tr!("Use Runner defaults"), disabled).on_click(
                    cx.listener(move |this, _, window, cx| {
                        this.bot_write(
                            "bots.settings.conversationModel",
                            params.clone(),
                            After::Profile,
                            window,
                            cx,
                        )
                    }),
                ),
            );
        }
        section.into_any_element()
    }

    fn render_bot_memory(&self, detail: &Details, cx: &mut Context<Self>) -> AnyElement {
        let mut section = v_flex().gap(px(12.)).max_w(px(640.));
        let scope = self.bots.scope.as_ref();
        let disabled = self.bots.busy
            || scope.map_or(detail.bot.archived_at.is_some(), |scope| scope.archived);
        if detail.capabilities.scoped_memory {
            let options = self
                .bots
                .scopes
                .iter()
                .filter(|scope| scope.kind != "bot" || scope.id == detail.bot.id);
            section = section.child(
                h_flex()
                    .flex_wrap()
                    .gap(px(6.))
                    .child(
                        bot_button(
                            "bot-memory-personal",
                            tr!("Conversation notes"),
                            self.bots.busy || self.bots.source.is_none(),
                        )
                        .when(scope.is_none(), |button| button.primary())
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.bots.scope = None;
                            this.load_bot_memory(false, cx);
                        })),
                    )
                    .children(options.map(|option| {
                        let selected = scope.is_some_and(|scope| {
                            scope.id == option.id && scope.kind == option.kind
                        });
                        let label = match option.kind.as_str() {
                            "project" => format!("Project: {}", option.title),
                            "bot" => format!("Bot: {}", option.title),
                            _ => option.title.clone(),
                        };
                        let option = option.clone();
                        bot_button(
                            SharedString::from(format!(
                                "bot-memory-scope-{}-{}",
                                option.kind, option.id
                            )),
                            label,
                            self.bots.busy,
                        )
                        .when(selected, |button| button.primary())
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.bots.scope = Some(option.clone());
                            this.load_bot_memory(false, cx);
                        }))
                    })),
            );
        }
        if let Some(scope) = scope.filter(|scope| {
            self.bots.restore.available
                && !scope.archived
                && matches!(scope.kind.as_str(), "bot" | "group")
        }) {
            section = section.child(self.render_backup_restore(scope, cx));
        }
        let (target, caption) = if let Some(scope) = scope {
            (
                json!({ "scope": scope.target(), "expectedRevision": self.bots.memory_revision }),
                scope.title.clone(),
            )
        } else if let Some(source) = self.bots.source.as_ref() {
            let index = detail
                .conversations
                .iter()
                .position(|row| row.thread_id == *source)
                .unwrap_or(0);
            (
                json!({ "botId": detail.bot.id, "threadId": source }),
                format!(
                    "New notes are filed from {}.",
                    self.bot_conversation_title(index, source, &detail.bot.name)
                ),
            )
        } else {
            return section
                .child(tr!("Start a conversation to file notes from it."))
                .into_any_element();
        };
        section = section
            .child(div().text_color(style::secondary_text(cx)).child(caption))
            .child(
                bot_button("bot-add-note", tr!("Add note"), disabled)
                    .primary()
                    .on_click(cx.listener(|this, _, window, cx| {
                        this.edit_bot(Edit::Note(None), String::new(), window, cx)
                    })),
            );
        if scope.is_some() && detail.bot.model_binding.is_some() && !self.bots.notes.is_empty() {
            let mut tidy = target.clone();
            tidy["botId"] = json!(detail.bot.id);
            section = section.child(
                bot_button("bot-tidy-scope", tr!("Tidy this memory"), disabled).on_click(
                    cx.listener(move |this, _, window, cx| {
                        this.bot_write(
                            "bots.memory.scope.tidy",
                            tidy.clone(),
                            After::Memory,
                            window,
                            cx,
                        )
                    }),
                ),
            );
        }
        if self.bots.notes.is_empty() && !self.bots.busy {
            section = section.child(div().child(tr!("No saved notes.")));
        }
        for note in &self.bots.notes {
            section = section.child(self.render_bot_note(note, &target, disabled, cx));
        }
        section = section.children(self.render_note_erasure_pending(cx));
        section
            .child(self.render_bot_history(&target, disabled, cx))
            .into_any_element()
    }

    fn render_bot_reviews(&self, detail: &Details, cx: &mut Context<Self>) -> AnyElement {
        let bot = &detail.bot;
        let enabled = bot.review_enabled.unwrap_or(false);
        let tidy = bot.tidy_enabled.unwrap_or(false);
        let disabled = self.bots.busy || bot.archived_at.is_some();
        let cached = self.bots.review_list.as_ref().filter(|(target, _)| {
            target.bot_id == bot.id && self.bots.source.as_ref() == Some(&target.thread_id)
        });
        let unavailable = cached.and_then(|(_, list)| list.unavailable.as_ref());
        let no_model = bot.model_binding.is_none() || unavailable.is_some();
        let refreshing = self.bots.review_refresh.pending();
        let settings =
            json!({ "botId": bot.id, "expectedRevision": bot.revision, "enabled": !enabled });
        let mut section = v_flex().gap(px(12.)).max_w(px(680.));
        section = section.child(
            bot_button(
                "bot-review-toggle",
                if enabled {
                    tr!("Turn off automatic review")
                } else {
                    tr!("Turn on automatic review")
                },
                disabled || (!enabled && no_model),
            )
            .on_click(cx.listener(move |this, _, window, cx| {
                this.bot_write(
                    "bots.settings.automaticReview",
                    settings.clone(),
                    After::Profile,
                    window,
                    cx,
                )
            })),
        );
        let tidy_settings =
            json!({ "botId": bot.id, "expectedRevision": bot.revision, "enabled": !tidy });
        section = section.child(
            bot_button(
                "bot-tidy-toggle",
                if tidy {
                    tr!("Turn off automatic tidy")
                } else {
                    tr!("Turn on automatic tidy")
                },
                disabled || (!tidy && no_model),
            )
            .on_click(cx.listener(move |this, _, window, cx| {
                this.bot_write(
                    "bots.settings.automaticTidy",
                    tidy_settings.clone(),
                    After::Profile,
                    window,
                    cx,
                )
            })),
        );
        if let Some(reason) = unavailable.cloned().or_else(|| {
            bot.model_binding.is_none().then(|| {
                tr!("Choose a conversation’s login and model in Bot settings first.").to_owned()
            })
        }) {
            section = section.child(div().text_color(style::secondary_text(cx)).child(reason));
        }
        if detail.conversations.is_empty() {
            return section
                .child(tr!("Start a conversation to see its memory reviews."))
                .into_any_element();
        }
        section = section.child(h_flex().flex_wrap().gap(px(6.)).children(
            detail.conversations.iter().enumerate().map(|(index, row)| {
                let thread_id = row.thread_id.clone();
                let selected = self.bots.source.as_ref() == Some(&thread_id);
                let title = self.bot_conversation_title(index, &thread_id, &bot.name);
                bot_button(
                    SharedString::from(format!("bot-review-conversation-{thread_id}")),
                    title,
                    self.bots.busy,
                )
                .when(selected, |button| button.primary())
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.bots.source = Some(thread_id.clone());
                    this.load_bot_reviews(cx);
                }))
            }),
        ));
        let offline = !self.connected();
        section = section.child(
            bot_button(
                "bot-refresh-reviews",
                tr!("Refresh reviews"),
                self.bots.busy || refreshing || offline,
            )
            .loading(refreshing)
            .on_click(cx.listener(|this, _, _, cx| this.load_bot_reviews(cx))),
        );
        if let Some(error) = &self.bots.review_refresh.error {
            section = section.child(div().text_color(cx.theme().danger).child(error.clone()));
        } else if !refreshing
            && !self.bots.busy
            && !offline
            && cached.is_some_and(|(_, list)| list.reports.is_empty())
        {
            section = section.child(tr!("No memory reviews yet."));
        }
        if let Some((target, list)) = cached {
            section = section.children(list.reports.iter().map(|report| {
                Self::render_bot_review_report(
                    target,
                    report,
                    disabled || refreshing || offline || self.bots.review_refresh.error.is_some(),
                    unavailable.is_none(),
                    cx,
                )
            }));
        }
        section.into_any_element()
    }

    fn render_bot_review_report(
        target: &ReviewTarget,
        report: &ReviewReport,
        disabled: bool,
        retry_available: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let source = &report.source;
        let mut row = v_flex()
            .gap(px(7.))
            .p(px(10.))
            .rounded(px(8.))
            .bg(style::primary_opacity(cx, 0.04))
            .child(div().font_weight(FontWeight::SEMIBOLD).child(format!(
                "{} · Events {}–{}",
                source.model, source.first, source.through
            )));
        if let Some(usage) = &report.usage {
            let tokens = usage
                .input_tokens
                .zip(usage.output_tokens)
                .map(|(input, output)| format!("{input} input / {output} output tokens."));
            let cost = usage
                .notional_usd
                .map(|cost| format!(" Estimated API cost ${cost:.4}."));
            if tokens.is_some() || cost.is_some() {
                row = row.child(div().text_color(style::secondary_text(cx)).child(format!(
                    "{}{}",
                    tokens.unwrap_or_default(),
                    cost.unwrap_or_default()
                )));
            }
        }
        if report.diagnostic.is_some() {
            row = row.child(tr!("The model reply could not be read."));
        }
        if report.rejected > 0 {
            row = row.child(format!(
                "{} suggestions could not be used.",
                report.rejected
            ));
        }
        let retry =
            json!({ "botId": target.bot_id, "threadId": target.thread_id, "reportId": report.id });
        row = row.child(
            bot_button(
                SharedString::from(format!("bot-review-retry-{}", report.id)),
                tr!("Review these messages again"),
                disabled || !retry_available,
            )
            .on_click(cx.listener(move |this, _, window, cx| {
                this.bot_write(
                    "bots.reviews.retry",
                    retry.clone(),
                    After::Reviews,
                    window,
                    cx,
                )
            })),
        );
        for (index, change) in report.changes.iter().enumerate() {
            let action = match change.op.as_str() {
                "add" => tr!("Add"),
                "remove" => tr!("Remove"),
                _ => tr!("Edit"),
            };
            let proposal = change
                .accepted_text
                .as_ref()
                .or(change.text.as_ref())
                .or(change.before.as_ref())
                .cloned()
                .unwrap_or_default();
            let status = match change.decision.as_str() {
                "approved" => tr!("Accepted"),
                "rejected" => tr!("Rejected"),
                _ => tr!("Pending"),
            };
            let heading = if change.decision == "erased" {
                tr!("Permanently erased").to_owned()
            } else if change.retained() {
                format!("{status} · {}", tr!("Note already saved"))
            } else {
                format!("{status} · {action}")
            };
            let mut item = v_flex()
                .gap(px(5.))
                .child(
                    div()
                        .id(SharedString::from(format!(
                            "bot-review-state-{}-{index}",
                            report.id
                        )))
                        .test_support()
                        .a11y_role(gpui_kit::Role::GenericContainer)
                        .aria_label(heading.clone())
                        .child(heading),
                )
                .when(!proposal.is_empty(), |item| {
                    item.child(
                        div()
                            .id(SharedString::from(format!(
                                "bot-review-proposal-{}-{index}",
                                report.id
                            )))
                            .test_support()
                            .a11y_role(gpui_kit::Role::GenericContainer)
                            .aria_label(proposal.clone())
                            .child(proposal.clone()),
                    )
                });
            if change.op == "edit" {
                if let Some(previous) = &change.before {
                    item = item.child(
                        div()
                            .text_color(style::secondary_text(cx))
                            .child(format!("Previous note: {previous}")),
                    );
                }
            }
            if change.decision == "pending" {
                let params = json!({ "botId": target.bot_id, "threadId": target.thread_id, "reportId": report.id, "index": index });
                let reject = params.clone();
                let report_id = report.id.clone();
                let target = target.clone();
                let mut buttons = h_flex()
                    .gap(px(6.))
                    .child(
                        bot_button(
                            SharedString::from(format!("bot-review-approve-{}-{index}", report.id)),
                            tr!("Accept"),
                            disabled,
                        )
                        .on_click(cx.listener(
                            move |this, _, window, cx| {
                                this.bot_write(
                                    "bots.reviews.approve",
                                    params.clone(),
                                    After::Reviews,
                                    window,
                                    cx,
                                )
                            },
                        )),
                    )
                    .child(
                        bot_button(
                            SharedString::from(format!("bot-review-reject-{}-{index}", report.id)),
                            tr!("Reject"),
                            disabled,
                        )
                        .on_click(cx.listener(
                            move |this, _, window, cx| {
                                this.bot_write(
                                    "bots.reviews.reject",
                                    reject.clone(),
                                    After::Reviews,
                                    window,
                                    cx,
                                )
                            },
                        )),
                    );
                if change.op != "remove" {
                    buttons = buttons.child(
                        bot_button(
                            SharedString::from(format!("bot-review-edit-{}-{index}", report.id)),
                            tr!("Edit and accept"),
                            disabled,
                        )
                        .on_click(cx.listener(
                            move |this, _, window, cx| {
                                this.edit_bot(
                                    Edit::Review(target.clone(), report_id.clone(), index),
                                    proposal.clone(),
                                    window,
                                    cx,
                                )
                            },
                        )),
                    );
                }
                item = item.child(buttons);
            }
            row = row.child(item);
        }
        row.into_any_element()
    }

    fn render_bot_note(
        &self,
        note: &Note,
        target: &Value,
        disabled: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let note_id = note.id.clone();
        let (edit_id, text) = (note_id.clone(), note.text.clone());
        let mut params = target.clone();
        params["entryId"] = json!(note_id);
        let remove = if self.bots.scope.is_some() {
            "bots.memory.scope.remove"
        } else {
            "bots.memory.remove"
        };
        let timing = match (&note.until, note.pinned) {
            (Some(until), _) => format!("Through {until}"),
            (None, true) => tr!("Pinned").into(),
            (None, false) => String::new(),
        };
        let topic = note.topic.as_ref().map(|topic| format!("Topic: {topic}"));
        let erase = self.note_erase_button(&note.id, &note.text, &note.id, cx);
        v_flex()
            .gap(px(7.))
            .p(px(12.))
            .rounded(px(8.))
            .bg(style::primary_opacity(cx, 0.04))
            .child(
                div()
                    .id(SharedString::from(format!("bot-note-{note_id}")))
                    .test_support()
                    .a11y_role(gpui_kit::Role::GenericContainer)
                    .aria_label(note.text.clone())
                    .child(note.text.clone()),
            )
            .when(!timing.is_empty(), |row| {
                row.child(div().text_color(style::secondary_text(cx)).child(timing))
            })
            .when_some(topic, |row, topic| {
                row.child(div().text_color(style::secondary_text(cx)).child(topic))
            })
            .child(
                h_flex()
                    .gap(px(8.))
                    .child(
                        bot_button(
                            SharedString::from(format!("bot-edit-note-{note_id}")),
                            tr!("Edit"),
                            disabled,
                        )
                        .on_click(cx.listener(
                            move |this, _, window, cx| {
                                this.edit_bot(
                                    Edit::Note(Some(edit_id.clone())),
                                    text.clone(),
                                    window,
                                    cx,
                                )
                            },
                        )),
                    )
                    .child(
                        bot_button(
                            SharedString::from(format!("bot-remove-note-{note_id}")),
                            tr!("Remove"),
                            disabled,
                        )
                        .on_click(cx.listener(
                            move |this, _, window, cx| {
                                this.bot_write(remove, params.clone(), After::Memory, window, cx)
                            },
                        )),
                    )
                    .children(erase),
            )
            .into_any_element()
    }

    fn render_bot_history(
        &self,
        target: &Value,
        disabled: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let mut history = v_flex().mt(px(8.)).gap(px(8.)).child(
            div()
                .font_weight(FontWeight::SEMIBOLD)
                .child(tr!("History")),
        );
        if self.bots.changes.is_empty() && !self.bots.busy {
            history = history.child(
                div()
                    .text_color(style::secondary_text(cx))
                    .child(tr!("No changes yet.")),
            );
        }
        for change in &self.bots.changes {
            let action = match change.op.as_str() {
                _ if change.restored.is_some() => tr!("Restored"),
                "add" => tr!("Added"),
                "remove" => tr!("Removed"),
                "tidy" => tr!("Tidied"),
                "erase" => tr!("Note erasure"),
                _ => tr!("Edited"),
            };
            let text = change
                .after
                .as_ref()
                .or(change.before.as_ref())
                .map(|line| line.trim_start_matches("- "))
                .unwrap_or("");
            let text = text.rsplit_once(" [id:").map_or(text, |(body, _)| body);
            let caption = format!(
                "{action} · {}",
                change.time.get(..10).unwrap_or(&change.time)
            );
            let restored = self
                .bots
                .changes
                .iter()
                .any(|later| later.restored.as_ref() == Some(&change.id));
            let mut params = target.clone();
            params["changeId"] = json!(change.id);
            let restore = if self.bots.scope.is_some() {
                "bots.memory.scope.restore"
            } else {
                "bots.memory.restore"
            };
            let erasure_status = (change.op == "erase")
                .then(|| self.note_erasure_caption(change.entry_id.as_deref(), cx));
            let erase = change.erasure_target.as_ref().and_then(|entry| {
                if self.bots.notes.iter().any(|note| note.id == *entry) {
                    None
                } else {
                    self.note_erase_button(entry, text, &change.id, cx)
                }
            });
            history = history.child(
                h_flex()
                    .gap(px(10.))
                    .child(
                        v_flex()
                            .flex_1()
                            .gap(px(2.))
                            .child(div().text_color(style::secondary_text(cx)).child(caption))
                            .when(!text.is_empty(), |row| {
                                row.child(div().child(text.to_owned()))
                            })
                            .children(erasure_status),
                    )
                    .when(
                        change.op != "erase" && change.erased_entry_id.is_none(),
                        |row| {
                            row.child(
                                bot_button(
                                    SharedString::from(format!("bot-restore-{}", change.id)),
                                    tr!("Undo change"),
                                    disabled || restored,
                                )
                                .on_click(cx.listener(
                                    move |this, _, window, cx| {
                                        this.bot_write(
                                            restore,
                                            params.clone(),
                                            After::Memory,
                                            window,
                                            cx,
                                        )
                                    },
                                )),
                            )
                        },
                    )
                    .children(erase),
            );
        }
        if self.bots.more.is_some() {
            history = history.child(
                bot_button(
                    "bot-more-history",
                    tr!("Load older changes"),
                    self.bots.busy,
                )
                .on_click(cx.listener(|this, _, _, cx| this.load_bot_memory(true, cx))),
            );
        }
        history.into_any_element()
    }

    pub(crate) fn render_bot_chip(
        &self,
        thread: &ThreadSummary,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        if !self.bots_on() || thread.is_remote() {
            return None;
        }
        let link = thread.bot_link.as_ref()?;
        if let Some(group_id) = link.group_id.clone() {
            return Some(
                bot_button("thread-bot-group", "Open Bot Group", self.bots.busy)
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.open_group_from_thread(group_id.clone(), window, cx);
                    }))
                    .into_any_element(),
            );
        }

        let (bot_id, thread_id) = (link.bot_id.clone(), thread.id.clone());
        let (request_bot, request_source) = (bot_id.clone(), thread_id.clone());
        let task = link.task_id.is_some();
        let task_action = self.render_task_thread_action(thread, link, cx);
        let label = self
            .bots
            .list
            .iter()
            .find(|bot| bot.id == bot_id)
            .map_or("Bot", |bot| bot.name.as_str())
            .to_owned();
        let tip = if task {
            tr!("Show this Bot’s background tasks")
        } else {
            tr!("Show the Bot’s notes and settings")
        };
        let chip = div()
            .id("thread-bot-chip")
            .flex_none()
            .px(px(7.))
            .py(px(2.))
            .rounded_full()
            .cursor_pointer()
            .bg(style::primary_opacity(cx, 0.06))
            .test_support()
            .a11y_role(gpui_kit::Role::Button)
            .aria_label(tip)
            .tip(tip)
            .on_click(cx.listener(move |this, _, _, cx| {
                this.open_bot_from_thread(bot_id.clone(), thread_id.clone(), cx);
                if task {
                    this.bots.tab = Tab::Tasks;
                    cx.notify();
                }
            }))
            .child(label);
        Some(
            h_flex()
                .gap(px(4.))
                .child(chip)
                .children(task_action)
                .when(self.bots.requests_available && !task, |row| {
                    row.child(
                        bot_button(
                            "thread-bot-requests",
                            tr!("Requests from this conversation"),
                            self.bots.busy,
                        )
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.open_bot_from_thread(
                                request_bot.clone(),
                                request_source.clone(),
                                cx,
                            );
                            this.bots.tab = Tab::Requests;
                            cx.notify();
                        })),
                    )
                })
                .into_any_element(),
        )
    }
}

enum After {
    WorkerChoices(String),
    WorkerQueued(String),
    WorkerHistory(String),
    Requests,
    Tasks,
    Teams,
    Profile,
    Conversation,
    Memory,
    BackupIndex,
    BackupNotes(String),
    Reviews,
}

impl Threadbear {
    fn edit_bot(
        &mut self,
        kind: Edit,
        before: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.bots.busy || self.bots.editor.is_some() {
            return;
        }
        let rows = if matches!(kind, Edit::Instructions | Edit::GrantChief(..)) {
            (4, 14)
        } else {
            (2, 6)
        };
        let placeholder = kind.label();
        let field = cx.new(|cx| {
            TextareaState::new(window, cx)
                .auto_grow(rows.0, rows.1)
                .placeholder(placeholder)
                .default_value(before)
        });
        crate::unsent::watch(&field, "a Bot setting or note being edited", cx);
        field.update(cx, |state, cx| state.focus(window, cx));
        crate::web_panels::keyboard_to_app(window);
        self.bots.editor = Some(Editor {
            kind,
            field,
            revision: self.bots.detail.as_ref().map(|detail| detail.bot.revision),
            memory_revision: self.bots.memory_revision.clone(),
        });
        self.bots.error = None;
        cx.notify();
    }

    fn save_bot_editor(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(editor) = &self.bots.editor else {
            return;
        };
        let text = editor.field.read(cx).value().trim().to_owned();
        let id = self.bots.selected.clone();
        let revision = editor.revision;
        let (method, params, after) = match &editor.kind {
            Edit::New => ("bots.create", json!({ "name": text }), After::Profile),
            Edit::Privacy => (
                "bots.settings.privacy",
                json!({ "botId": id, "expectedRevision": revision, "folder": text }),
                After::Profile,
            ),
            Edit::Review(target, report_id, index) => (
                "bots.reviews.approve",
                json!({ "botId": target.bot_id, "threadId": target.thread_id, "reportId": report_id, "index": index, "text": text }),
                After::Reviews,
            ),
            Edit::NewTeam => (
                "bots.teams.create",
                json!({ "title": text, "memberIds": [] }),
                After::Teams,
            ),
            Edit::RenameTeam(team_id, revision) => (
                "bots.teams.update",
                json!({ "teamId": team_id, "expectedRevision": revision, "title": text }),
                After::Teams,
            ),
            Edit::GrantChief(team_id, revision, bot_id) => {
                let Ok(grant) = serde_json::from_str::<Value>(&text) else {
                    self.bots.error = Some(
                        tr!("Enter a JSON object with the permissions for this Chief.").into(),
                    );
                    cx.notify();
                    return;
                };
                (
                    "bots.teams.setGrants",
                    json!({ "teamId": team_id, "expectedRevision": revision, "botId": bot_id, "grant": grant }),
                    After::Teams,
                )
            }
            Edit::TaskStart => {
                let Some((title, brief)) = text.split_once('\n') else {
                    self.bots.error = Some(
                        tr!("Write the task title on the first line, then add a brief.").into(),
                    );
                    cx.notify();
                    return;
                };
                (
                    "bots.tasks.start",
                    json!({ "threadId": self.bots.source, "title": title.trim(), "brief": brief.trim() }),
                    After::Tasks,
                )
            }
            Edit::Worker(source, target) => (
                "bots.workers.start",
                json!({ "threadId": source, "targetRunnerId": target, "text": text }),
                After::WorkerQueued(source.clone()),
            ),
            Edit::TaskWrite(task_id) => (
                "bots.tasks.send",
                json!({ "taskId": task_id, "text": text }),
                After::Tasks,
            ),
            Edit::TaskRetry(task_id, revision) => (
                "bots.tasks.retry",
                json!({ "taskId": task_id, "expectedRevision": revision, "brief": text }),
                After::Tasks,
            ),
            Edit::RequestRerun(request_id, expected_revision) => (
                "bots.requests.rerun",
                json!({ "threadId": self.bots.source, "requestId": request_id, "expectedRevision": expected_revision, "text": text }),
                After::Requests,
            ),
            Edit::Note(entry) => {
                let scoped = self.bots.scope.is_some();
                let mut params = if let Some(scope) = &self.bots.scope {
                    json!({ "scope": scope.target(), "expectedRevision": editor.memory_revision, "text": text })
                } else {
                    json!({ "botId": id, "threadId": self.bots.source, "text": text })
                };
                let method = if let Some(entry) = entry {
                    params["entryId"] = json!(entry);
                    if scoped {
                        "bots.memory.scope.edit"
                    } else {
                        "bots.memory.edit"
                    }
                } else {
                    if scoped {
                        "bots.memory.scope.add"
                    } else {
                        "bots.memory.add"
                    }
                };
                (method, params, After::Memory)
            }
            kind => {
                let field = match kind {
                    Edit::Name => "name",
                    Edit::Role => "role",
                    _ => "instructions",
                };
                let mut params = json!({ "botId": id, "expectedRevision": revision });
                params[field] = json!(text);
                ("bots.update", params, After::Profile)
            }
        };
        self.bot_write(method, params, after, window, cx);
    }

    fn new_bot_conversation(
        &mut self,
        bot_id: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.bots.busy {
            return;
        }
        let operation = match &self.bots.pending_conversation {
            Some((id, operation)) if id == &bot_id => operation.clone(),
            _ => {
                self.bots.operation += 1;
                let operation = format!(
                    "desktop-{}-{}-{}",
                    std::process::id(),
                    now_ms(),
                    self.bots.operation
                );
                self.bots.pending_conversation = Some((bot_id.clone(), operation.clone()));
                operation
            }
        };
        self.bot_write(
            "bots.conversations.create",
            json!({ "botId": bot_id, "operationId": operation }),
            After::Conversation,
            window,
            cx,
        );
    }

    fn bot_write(
        &mut self,
        method: &'static str,
        mut params: Value,
        after: After,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.bots.busy {
            return;
        }
        let review_view = if matches!(after, After::Reviews) {
            let Some(view) = self.visible_review_view().filter(|view| {
                params["botId"].as_str() == Some(view.target.bot_id.as_str())
                    && params["threadId"].as_str() == Some(view.target.thread_id.as_str())
            }) else {
                return;
            };
            self.bots.review_refresh.observe(Some(view.clone()));
            self.bots.review_refresh.begin_write();
            Some(view)
        } else {
            None
        };
        if params["operationId"].is_null()
            && (method.starts_with("bots.reviews.")
                || method.starts_with("bots.memory.scope.")
                || matches!(
                    method,
                    "bots.settings.privacy"
                        | "bots.settings.automaticReview"
                        | "bots.settings.automaticTidy"
                        | "bots.requests.rerun"
                        | "bots.tasks.start"
                        | "bots.workers.start"
                        | "bots.tasks.send"
                        | "bots.tasks.retry"
                        | "bots.duplicate"
                        | "bots.conversations.attach"
                        | "bots.memory.createBackup"
                        | "bots.memory.recoverFromBackup"
                        | "bots.memory.erase"
                ))
        {
            let operation = match &self.bots.pending_write {
                Some((previous, payload, id)) if *previous == method && *payload == params => {
                    id.clone()
                }
                _ => {
                    self.bots.operation += 1;
                    let operation = format!(
                        "desktop-{}-{}-{}",
                        std::process::id(),
                        now_ms(),
                        self.bots.operation
                    );
                    self.bots.pending_write = Some((method, params.clone(), operation.clone()));
                    operation
                }
            };
            params["operationId"] = json!(operation);
        }
        self.bots.busy = true;
        self.bots.error = None;
        let client = self.client.clone();
        cx.notify();
        cx.spawn_in(window, async move |this, cx| {
            let result = call(client, method, params).await;
            this.update_in(cx, |this, window, cx| {
                this.bots.busy = false;
                if let Some(view) = &review_view {
                    let current = this.visible_review_view();
                    let owns_result = current.as_ref() == Some(view);
                    let refresh = &mut this.bots.review_refresh;
                    refresh.observe(current);
                    refresh.end_write(&view.target, result.is_ok());
                    if !owns_result {
                        // A completed write may still warrant a fresh list, but
                        // it cannot dismiss a draft in a different view/session.
                        this.start_bot_reviews_read(cx);
                        cx.notify();
                        return;
                    }
                }
                match result {
                    Ok(value) => {
                        this.bots.pending_write = None;
                        this.bot_written(after, value, window, cx);
                    }
                    Err(error) => this.bots.error = Some(error.message),
                }
                if review_view.is_some() {
                    this.start_bot_reviews_read(cx);
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn load_bot_worker_history(
        &mut self,
        source: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.bot_write(
            "bots.workers.history",
            json!({ "threadId": source }),
            After::WorkerHistory(source),
            window,
            cx,
        );
    }

    fn bot_written(
        &mut self,
        after: After,
        value: Value,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        match after {
            After::WorkerChoices(source) => {
                let runners =
                    serde_json::from_value::<Vec<BotWorkerTarget>>(value["runners"].clone())
                        .unwrap_or_default();
                if runners.is_empty() {
                    self.bots.worker_choices = None;
                    self.bots.error =
                        Some(tr!("No other Runner can take Bot work right now.").into());
                } else {
                    self.bots.worker_choices = Some((source, runners));
                }
            }
            After::WorkerQueued(source) => {
                if value["requestId"].as_str().is_some() {
                    self.bots.editor = None;
                    self.bots.worker_choices = None;
                    self.load_bot_worker_history(source, window, cx);
                } else {
                    self.bots.error =
                        Some(tr!("The Runner did not return the worker request.").into());
                }
            }
            After::WorkerHistory(source) => {
                match serde_json::from_value::<Vec<BotWorkerRequest>>(value) {
                    Ok(rows) => self.bots.worker_history = Some((source, rows)),
                    Err(_) => {
                        self.bots.error = Some(tr!("Worker requests could not be read.").into())
                    }
                }
            }
            After::Profile => {
                let Ok(profile) = serde_json::from_value::<Profile>(value["bot"].clone()) else {
                    self.bots.error = Some(tr!("The Runner did not return the saved Bot.").into());
                    return;
                };
                self.bots.editor = None;
                let id = profile.id.clone();
                self.bots.list.retain(|bot| bot.id != id);
                self.bots.list.push(profile);
                if self.bots.selected.as_ref() != Some(&id) {
                    self.select_bot(id, None, cx);
                } else {
                    self.load_bot(id, cx);
                }
            }
            After::Conversation => {
                let Ok(thread) = serde_json::from_value::<ThreadSummary>(value["thread"].clone())
                else {
                    self.bots.error =
                        Some(tr!("The Runner did not return the new conversation.").into());
                    return;
                };
                self.bots.pending_conversation = None;
                self.bots.roster.close_attachment();
                let id = thread.id.clone();
                self.store_reply_summary(thread);
                if self.home_page() == Some(SidebarMode::Bots) {
                    self.open_thread_from_page(id, window, cx);
                }
                self.load_list(cx);
            }
            After::Memory => {
                self.bots.editor = None;
                self.load_bot_memory(false, cx);
            }
            After::BackupIndex => {
                if self.bots.restore.show_backups(value).is_err() {
                    self.bots.error =
                        Some(tr!("The Runner could not return the Bot backups.").into());
                }
            }
            After::BackupNotes(backup_id) => {
                if self.bots.restore.show_notes(backup_id, value).is_err() {
                    self.bots.error =
                        Some(tr!("The Runner could not preview this Bot backup.").into());
                }
            }
            After::Teams => {
                self.bots.editor = None;
                self.bots.selected_team = value["team"]["id"].as_str().map(str::to_owned);
                self.load_bot_teams(cx);
            }
            After::Tasks => {
                self.bots.editor = None;
                self.load_bot_tasks(false, cx);
                if value["saved"].as_bool() == Some(false) {
                    self.bots.error = Some(
                        tr!("The task stopped, but the Runner could not save the stop.").into(),
                    );
                }
            }
            After::Requests => {
                self.bots.editor = None;
                self.load_bot_requests(cx);
            }
            After::Reviews => self.bots.editor = None,
        }
    }
}

#[cfg(test)]
mod review_refresh_tests {
    use super::{ReviewRefresh, ReviewTarget, ReviewView};
    use serde_json::json;

    #[test]
    fn only_a_retained_approved_add_is_labelled_as_already_saved() {
        use super::ReviewChange;

        for (value, retained) in [
            (json!({"op": "add", "decision": "approved"}), false),
            (
                json!({"op": "add", "decision": "approved", "retainedEntryId": null}),
                false,
            ),
            (
                json!({"op": "add", "decision": "approved", "retainedEntryId": "existing-note"}),
                true,
            ),
            (
                json!({"op": "add", "decision": "pending", "matchedEntryId": "existing-note"}),
                false,
            ),
            (json!({"op": "erased", "decision": "erased"}), false),
        ] {
            let change: ReviewChange = serde_json::from_value(value).unwrap();
            assert_eq!(change.retained(), retained);
        }
    }

    #[test]
    fn notice_requires_the_two_camel_case_ids_but_allows_a_future_field() {
        let target: ReviewTarget = serde_json::from_value(json!({
            "botId": "bot-a", "threadId": "thread-1", "future": true,
        }))
        .unwrap();
        assert_eq!(target, view("bot-a", "thread-1", 1, 1).target);
        assert!(serde_json::from_value::<ReviewTarget>(json!({"botId": "bot-a"})).is_err());
        assert!(
            serde_json::from_value::<ReviewTarget>(json!({"botId": "bot-a", "threadId": 1}))
                .is_err()
        );
    }

    fn view(bot: &str, thread: &str, page: u64, session: u64) -> ReviewView {
        ReviewView {
            target: ReviewTarget {
                bot_id: bot.into(),
                thread_id: thread.into(),
            },
            page,
            session,
        }
    }

    #[test]
    fn only_the_open_reviews_receive_notifications_and_bursts_queue_one_read() {
        let a = view("bot-a", "thread-1", 1, 1);
        let mut refresh = ReviewRefresh::default();
        assert!(!refresh.note(&a.target));
        refresh.observe(Some(a.clone()));
        let (reading, asked) = refresh.start().unwrap();
        assert_eq!(asked, a);
        assert!(!refresh.note(&view("bot-a", "thread-2", 1, 1).target));
        assert!(!refresh.note(&view("bot-b", "thread-1", 1, 1).target));
        assert!(refresh.settle(reading));
        assert!(refresh.start().is_none());

        assert!(refresh.note(&a.target));
        let (reading, _) = refresh.start().unwrap();
        assert!(refresh.note(&a.target));
        assert!(refresh.note(&a.target));
        assert!(refresh.start().is_none());
        assert!(!refresh.settle(reading));
        let (follow_up, asked) = refresh.start().unwrap();
        assert_eq!(asked, a);
        assert!(refresh.settle(follow_up));
        assert!(refresh.start().is_none());
    }

    #[test]
    fn approval_and_notifications_share_the_next_read_even_on_failure() {
        let a = view("bot-a", "thread-1", 1, 1);
        let mut refresh = ReviewRefresh::default();
        refresh.observe(Some(a.clone()));
        let (reading, _) = refresh.start().unwrap();
        refresh.begin_write();
        assert!(refresh.note(&a.target));
        assert!(!refresh.settle(reading));
        assert!(refresh.start().is_none());
        // Even a refused write must drain a notification received while saving.
        refresh.end_write(&a.target, false);
        let (reading, _) = refresh.start().unwrap();
        refresh.begin_write();
        assert!(refresh.note(&a.target));
        refresh.end_write(&a.target, true);
        assert!(refresh.start().is_none());
        assert!(!refresh.settle(reading));
        let (follow_up, asked) = refresh.start().unwrap();
        assert_eq!(asked, a);
        assert!(refresh.settle(follow_up));
        assert!(refresh.start().is_none());

        // A successful approval alone also requests a fresh list.
        refresh.begin_write();
        refresh.end_write(&a.target, true);
        assert_eq!(refresh.start().unwrap().1, a);
    }

    #[test]
    fn old_reads_cannot_publish_after_a_b_a_view_exit_or_reconnect() {
        let a = view("bot-a", "thread-1", 1, 1);
        let b = view("bot-a", "thread-2", 1, 1);
        let mut refresh = ReviewRefresh::default();
        refresh.observe(Some(a.clone()));
        let (first_a, _) = refresh.start().unwrap();
        refresh.observe(Some(b));
        let (read_b, _) = refresh.start().unwrap();
        refresh.observe(Some(a.clone()));
        let (second_a, _) = refresh.start().unwrap();
        assert!(!refresh.settle(first_a));
        assert!(!refresh.settle(read_b));

        refresh.observe(None);
        assert!(!refresh.note(&a.target));
        refresh.observe(Some(view("bot-a", "thread-1", 2, 1)));
        let (reopened, _) = refresh.start().unwrap();
        assert!(!refresh.settle(second_a));
        refresh.observe(None);
        refresh.observe(Some(view("bot-a", "thread-1", 2, 2)));
        let (reconnected, asked) = refresh.start().unwrap();
        assert_eq!(asked.session, 2);
        assert!(!refresh.settle(reopened));
        assert!(refresh.settle(reconnected));
        assert!(refresh.start().is_none());
    }
}

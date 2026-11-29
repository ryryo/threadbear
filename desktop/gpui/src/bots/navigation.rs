//! Owner-confirmed opens from the native Bot roster and conversation list.
use super::{Tab, Threadbear};
use crate::shell::SidebarMode;
use gpui_kit::*;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::Arc;
use std::time::{Duration, Instant};
use threadbear_core::inbox::{BotLink, ThreadSummary};
use threadbear_core::tr;

const OPEN: &str = "bots.conversations.open";
const ROW_WAIT: Duration = Duration::from_secs(2);
const ROW_POLL: Duration = Duration::from_millis(50);

#[derive(Clone)]
pub(super) struct Connection {
    pub client: Arc<crate::Client>,
    pub session: u64,
}

impl Connection {
    pub(super) fn current(&self, app: &Threadbear) -> bool {
        Arc::ptr_eq(&self.client, &app.client)
            && app.client.connected_session() == Some(self.session)
    }
}

type Reply = Result<Value, crate::RpcError>;
type Request = tokio::task::JoinHandle<Reply>;

pub(super) fn navigation_rpc(
    connection: &Connection,
    method: &'static str,
    params: Value,
) -> Request {
    let request = connection
        .client
        .enqueue_on_session(connection.session, method, params);
    crate::RT.spawn(async move { request?.await })
}

#[derive(Default)]
pub(super) struct Navigation {
    pub connection: Option<Connection>,
    pub confirmation: bool,
    serial: u64,
    pending: Option<Pending>,
    // Closing the view drops the pending UI, not an already-issued owner write.
    confirming: HashSet<String>,
}

impl Navigation {
    pub(super) fn waiting_for(&self, bot: &str, target: Option<&str>) -> bool {
        self.pending.as_ref().is_some_and(|pending| {
            pending.bot == bot && target.is_none_or(|id| pending.direct.as_deref() == Some(id))
        })
    }

    pub(super) fn busy(&self) -> bool {
        self.pending.is_some()
    }

    pub(super) fn confirming(&self, bot: &str) -> bool {
        self.confirming.contains(bot)
    }
}

struct Pending {
    serial: u64,
    bot: String,
    direct: Option<String>, // None for a click in the roster, even with active Thread context.
    revision: u64,
}

#[derive(PartialEq)]
struct Target {
    thread: String,
    link: BotLink,
}

#[derive(PartialEq)]
enum Row {
    Missing,
    Ineligible,
    Eligible,
}

impl Target {
    fn read_target(value: &Value, bot: &str, explicit: bool) -> Option<Self> {
        let conversation = &value["conversation"];
        let thread: ThreadSummary = serde_json::from_value(value["thread"].clone()).ok()?;
        let archived = thread.is_archived();
        let link = thread.bot_link?;
        (conversation["botId"].as_str() == Some(bot)
            && conversation["threadId"].as_str() == Some(thread.id.as_str())
            && conversation["id"].as_str() == Some(link.conversation_id.as_str())
            && link.bot_id == bot
            && link.task_id.is_none()
            && link.group_id.is_none()
            && thread.moving.is_none()
            && (explicit || !archived))
            .then_some(Self {
                thread: thread.id,
                link,
            })
    }

    fn cache(&self, app: &Threadbear, explicit: bool) -> Row {
        match app.threads.get(&self.thread) {
            None => Row::Missing,
            Some(row)
                if row.id == self.thread
                    && row.runner_id.is_none()
                    && row.moving.is_none()
                    && row.bot_link.as_ref() == Some(&self.link)
                    && (explicit || !row.is_archived()) =>
            {
                Row::Eligible
            }
            Some(_) => Row::Ineligible,
        }
    }
}

enum Admission {
    Done,
    Wait,
    Confirm(Request),
}

impl Threadbear {
    pub(crate) fn cancel_bot_navigation(&mut self) -> bool {
        self.bots.navigation.pending.take().is_some()
    }

    pub(crate) fn cancel_roster_navigation(&mut self) {
        if self
            .bots
            .navigation
            .pending
            .as_ref()
            .is_some_and(|pending| pending.direct.is_none())
        {
            self.cancel_bot_navigation();
        }
    }

    pub(super) fn bot_navigation_confirmation(&self) -> bool {
        self.bots.navigation.confirmation
            && self
                .bots
                .navigation
                .connection
                .as_ref()
                .is_some_and(|c| c.current(self))
    }

    fn bot_navigation_is_current(&self, serial: u64, connection: &Connection, cx: &App) -> bool {
        connection.current(self)
            && self.bot_navigation_confirmation()
            && self.mode == SidebarMode::Bots
            && !self.bots.busy
            && self.bots.editor.is_none()
            && self
                .bots
                .navigation
                .pending
                .as_ref()
                .is_some_and(|pending| {
                    pending.serial == serial
                        && pending.revision == self.bots.view_revision
                        && if pending.direct.is_some() {
                            self.home_page() == Some(SidebarMode::Bots)
                                && self.bots.selected.as_ref() == Some(&pending.bot)
                                && self.bots.tab == Tab::Conversations
                                && !self.bots.groups.visible
                                && !self.bots.show_schedules
                                && !self.bots.show_teams
                                && !self.bots.workspace_move.visible
                        } else {
                            self.threads_showing(cx)
                        }
                })
    }

    fn end_bot_navigation(&mut self, serial: u64, cx: &mut Context<Self>) {
        if self
            .bots
            .navigation
            .pending
            .as_ref()
            .is_some_and(|pending| pending.serial == serial)
        {
            self.cancel_bot_navigation();
            cx.notify();
        }
    }

    pub(super) fn resolve_bot_navigation(
        &mut self,
        connection: Connection,
        bot: String,
        direct: Option<String>,
        explicit: Option<(String, String)>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let nav = &mut self.bots.navigation;
        if nav.busy() || nav.confirming(&bot) {
            return;
        }
        nav.serial = nav.serial.wrapping_add(1);
        let serial = nav.serial;
        nav.pending = Some(Pending {
            serial,
            bot: bot.clone(),
            direct,
            revision: self.bots.view_revision,
        });
        self.bots.error = None;
        cx.notify();

        let mut params = json!({ "botId": bot, "intent": { "kind": "resolve" } });
        if let Some((conversation, thread)) = &explicit {
            params["target"] = json!({ "conversationId": conversation, "threadId": thread });
        }
        let resolve = navigation_rpc(&connection, OPEN, params);
        cx.spawn_in(window, async move |this, cx| {
            let reply = resolve.await;
            let resolved = this
                .update_in(cx, |app, _, cx| {
                    let mut error = tr!("Could not open this Bot conversation.").to_owned();
                    if app.bot_navigation_is_current(serial, &connection, cx) {
                        match reply {
                            Ok(Ok(value)) => {
                                if value["selectionRequired"].as_bool() == Some(true) {
                                    if explicit.is_none() && value.get("navigationStamp").is_none()
                                    {
                                        app.end_bot_navigation(serial, cx);
                                        app.show_bot_details(bot.clone(), false, cx);
                                        return None;
                                    }
                                } else if let (Some(target), Some(stamp)) = (
                                    Target::read_target(&value, &bot, explicit.is_some()).filter(
                                        |target| {
                                            explicit.as_ref().is_none_or(|(id, thread)| {
                                                id == &target.link.conversation_id
                                                    && thread == &target.thread
                                            })
                                        },
                                    ),
                                    value["navigationStamp"]
                                        .as_str()
                                        .filter(|stamp| !stamp.is_empty()),
                                ) {
                                    return Some((target, stamp.to_owned()));
                                }
                            }
                            Ok(Err(failure)) => error = failure.message,
                            Err(_) => {}
                        }
                        app.show_error(error, cx);
                    }
                    app.end_bot_navigation(serial, cx);
                    None
                })
                .ok()
                .flatten();
            let Some((target, stamp)) = resolved else {
                return;
            };
            let deadline = Instant::now() + ROW_WAIT;
            let mut first = true;
            loop {
                let admission = this
                    .update_in(cx, |app, _, cx| {
                        app.advance_bot_navigation(
                            serial,
                            &connection,
                            &target,
                            &stamp,
                            explicit.is_some(),
                            first,
                            deadline,
                            cx,
                        )
                    })
                    .unwrap_or(Admission::Done);
                match admission {
                    Admission::Done => return,
                    Admission::Wait => {
                        first = false;
                        cx.background_executor().timer(ROW_POLL).await;
                    }
                    Admission::Confirm(request) => {
                        let reply = request.await.ok();
                        this.update_in(cx, |app, window, cx| {
                            app.finish_bot_confirmation(
                                serial,
                                &connection,
                                target,
                                explicit.is_some(),
                                reply,
                                window,
                                cx,
                            );
                        })
                        .ok();
                        return;
                    }
                }
            }
        })
        .detach();
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "the native turn owns all admission checks and the one-shot dispatch"
    )]
    fn advance_bot_navigation(
        &mut self,
        serial: u64,
        connection: &Connection,
        target: &Target,
        stamp: &str,
        explicit: bool,
        first: bool,
        deadline: Instant,
        cx: &mut Context<Self>,
    ) -> Admission {
        if !self.bot_navigation_is_current(serial, connection, cx) {
            self.end_bot_navigation(serial, cx);
            return Admission::Done;
        }
        if Instant::now() < deadline {
            match target.cache(self, explicit) {
                Row::Missing => {
                    if first {
                        self.load_list(cx);
                    }
                    return Admission::Wait;
                }
                Row::Eligible
                    if self
                        .bots
                        .navigation
                        .confirming
                        .insert(target.link.bot_id.clone()) =>
                {
                    // Admission and dispatch share this native turn. No later retry or fallback.
                    let params = json!({ "botId": target.link.bot_id,
                            "target": { "conversationId": target.link.conversation_id, "threadId": target.thread },
                            "intent": { "kind": "confirm", "stamp": stamp } });
                    return Admission::Confirm(navigation_rpc(connection, OPEN, params));
                }
                Row::Eligible | Row::Ineligible => {}
            }
        }
        self.end_bot_navigation(serial, cx);
        self.show_error(tr!("Could not open this Bot conversation.").into(), cx);
        Admission::Done
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "reconcile the admitted target in its original window only"
    )]
    fn finish_bot_confirmation(
        &mut self,
        serial: u64,
        connection: &Connection,
        target: Target,
        explicit: bool,
        reply: Option<Reply>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.bots.navigation.confirming.remove(&target.link.bot_id);
        cx.notify();
        let current = self.bot_navigation_is_current(serial, connection, cx);
        self.end_bot_navigation(serial, cx);
        if !current {
            return;
        }
        let bot_id = &target.link.bot_id;
        match reply {
            Some(Ok(value))
                if Target::read_target(&value, bot_id, explicit).as_ref() == Some(&target)
                    && target.cache(self, explicit) == Row::Eligible =>
            {
                if let Some(bot) = self.bots.list.iter_mut().find(|item| &item.id == bot_id) {
                    bot.current_conversation_id = Some(target.link.conversation_id);
                }
                self.dismiss_bot_profile(false, cx);
                self.open(target.thread, window, cx);
            }
            Some(Err(error)) => self.show_error(error.message, cx),
            _ => self.show_error(tr!("Could not open this Bot conversation.").into(), cx),
        }
    }
}

use super::*;
use threadbear_core::trn;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct TaskCard {
    id: String,
    title: String,
    thread_id: String,
    source_thread_id: String,
    revision: u64,
    state: TaskStatus,
}

#[derive(Deserialize)]
struct TaskStatus {
    status: String,
    outcome: Option<TaskOutcome>,
}

#[derive(Deserialize)]
struct TaskOutcome {
    summary: String,
}

impl TaskStatus {
    fn label(&self) -> &'static str {
        match self.status.as_str() {
            "reserved" => tr!("Starting"),
            "queued" => tr!("Queued"),
            "running" => tr!("Running"),
            "waiting_work" => tr!("Waiting for replies"),
            "completed" => tr!("Completed"),
            "failed" => tr!("Failed"),
            "interrupted" => tr!("Interrupted"),
            "stopped" => tr!("Stopped"),
            _ => tr!("Status unavailable"),
        }
    }
}

pub(super) fn task_origin(thread: &ThreadSummary) -> Option<&str> {
    let start = thread.started_by.as_ref()?;
    (start["kind"].as_str() == Some("thread"))
        .then(|| start["threadId"].as_str())
        .flatten()
}

impl Threadbear {
    pub(super) fn workspace_task_source<'a>(&self, thread: &'a ThreadSummary) -> Option<&'a str> {
        let link = thread.bot_link.as_ref()?;
        if thread.is_remote()
            || thread.is_archived()
            || thread.moving.is_some()
            || link.group_id.is_some()
            || link.task_id.as_deref() != Some(link.conversation_id.as_str())
        {
            return None;
        }
        let source = task_origin(thread)?;
        let source_bot = workspace::personal_bot(self.threads.get(source)?)?;
        (source_bot == link.bot_id).then_some(source)
    }

    fn workspace_task_card(&self, id: &str, thread: &str, source: &str) -> bool {
        self.mode == SidebarMode::Bots
            && self.threads.get(thread).is_some_and(|thread| {
                thread.bot_link.as_ref().is_some_and(|link| {
                    link.task_id.as_deref() == Some(id)
                        && self.bots.selected.as_deref() == Some(link.bot_id.as_str())
                }) && self.workspace_task_source(thread) == Some(source)
            })
    }

    pub(super) fn render_task_thread_action(
        &self,
        thread: &ThreadSummary,
        link: &threadbear_core::inbox::BotLink,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        if !self.bots.tasks_available {
            return None;
        }
        if link.task_id.is_some() {
            let source = task_origin(thread)?.to_owned();
            let task = thread.id.clone();
            return Some(
                bot_button(
                    "thread-task-source",
                    tr!("Original conversation"),
                    !self.threads.contains_key(&source),
                )
                .on_click(cx.listener(move |this, _, window, cx| {
                    if this.mode == SidebarMode::Bots
                        && this
                            .threads
                            .get(&task)
                            .and_then(|thread| this.workspace_task_source(thread))
                            == Some(source.as_str())
                    {
                        this.open_workspace_thread(source.clone(), window, cx);
                    } else {
                        this.open_thread_from_page(source.clone(), window, cx);
                    }
                }))
                .into_any_element(),
            );
        }
        let active = self
            .threads
            .values()
            .filter(|other| {
                other.bot_link.as_ref().is_some_and(|other_link| {
                    other_link.task_id.is_some() && other_link.bot_id == link.bot_id
                }) && task_origin(other) == Some(thread.id.as_str())
                    && matches!(other.status.as_str(), "starting" | "running" | "waiting")
            })
            .count();
        let label = match active {
            0 => tr!("Background tasks").to_string(),
            _ => trn!(
                "1 active background task",
                "{count} active background tasks",
                active
            ),
        };
        let bot = link.bot_id.clone();
        let thread = thread.id.clone();
        let manage_bot = bot.clone();
        let manage_thread = thread.clone();
        let has_island = self.can_open_conversation_tasks(cx);
        Some(
            h_flex()
                .gap(px(4.))
                .child(
                    bot_button("thread-background-tasks", label, self.bots.busy).on_click(
                        cx.listener(move |this, _, window, cx| {
                            if this.can_open_conversation_tasks(cx) {
                                if this
                                    .open_thread()
                                    .is_some_and(|current| current.id == thread)
                                {
                                    this.open_conversation_tasks(
                                        conversation_memory::Target::Bot(bot.clone()),
                                        window,
                                        cx,
                                    );
                                }
                            } else {
                                this.open_bot_from_thread(bot.clone(), thread.clone(), cx);
                                this.bots.tab = Tab::Tasks;
                                cx.notify();
                            }
                        }),
                    ),
                )
                .children(has_island.then(|| {
                    bot_button(
                        "thread-manage-tasks",
                        tr!("Manage Bot tasks"),
                        self.bots.busy,
                    )
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.open_bot_from_thread(manage_bot.clone(), manage_thread.clone(), cx);
                        this.bots.tab = Tab::Tasks;
                        cx.notify();
                    }))
                }))
                .into_any_element(),
        )
    }

    pub(super) fn load_bot_tasks(&mut self, append: bool, cx: &mut Context<Self>) {
        let Some(bot_id) = self.bots.selected.clone() else {
            return;
        };
        let before = if append {
            self.bots.task_more.clone()
        } else {
            None
        };
        if !append {
            self.bots.tasks.clear();
            self.bots.task_result = None;
        }
        let client = self.client.clone();
        self.bots.busy = true;
        self.bots.error = None;
        cx.notify();
        cx.spawn(async move |this, cx| {
            let mut params = json!({ "botId": bot_id });
            if let Some(cursor) = before {
                params["before"] = json!(cursor);
            }
            let reply = call(client, "bots.tasks.list", params).await;
            this.update(cx, |this, cx| {
                this.bots.busy = false;
                match reply {
                    Ok(value) => {
                        match serde_json::from_value::<Vec<TaskCard>>(value["rows"].clone()) {
                            Ok(rows) => {
                                this.bots.tasks.extend(rows);
                                this.bots.task_more = value["more"].as_str().map(str::to_owned);
                            }
                            Err(_) => {
                                this.bots.error =
                                    Some(tr!("Could not read this Bot’s tasks.").into())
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

    fn load_task_result(&mut self, id: String, cx: &mut Context<Self>) {
        if self.bots.busy {
            return;
        }
        self.bots.busy = true;
        self.bots.error = None;
        cx.notify();
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            let reply = call(client, "bots.tasks.read", json!({ "taskId": id })).await;
            this.update(cx, |this, cx| {
                this.bots.busy = false;
                match reply {
                    Ok(value) => {
                        match serde_json::from_value::<RequestResult>(value["result"].clone()) {
                            Ok(result) => this.bots.task_result = Some((id, result)),
                            Err(_) => {
                                this.bots.error = Some(tr!("This task has no saved answer.").into())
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

    pub(super) fn render_bot_tasks(&self, details: &Details, cx: &mut Context<Self>) -> AnyElement {
        let busy = self.bots.busy;
        let mut page = v_flex().gap(px(12.)).max_w(px(680.));
        if details.conversations.is_empty() {
            return page
                .child(bot_card(cx).child(bot_meta(
                    tr!("Start a conversation before starting a background task."),
                    cx,
                )))
                .into_any_element();
        }
        page = page.child(
            bot_card(cx)
                .child(bot_section_heading(tr!("Background tasks")))
                .child(self.render_bot_source_picker(details, Tab::Tasks, "bot-task-source-", cx))
                .child(
                    h_flex()
                        .gap(px(6.))
                        .flex_wrap()
                        .child(
                            bot_button(
                                "bot-start-task",
                                tr!("New background task"),
                                busy || details.bot.archived_at.is_some(),
                            )
                            .primary()
                            .on_click(cx.listener(
                                |this, _, window, cx| {
                                    this.edit_bot(Edit::TaskStart, String::new(), window, cx)
                                },
                            )),
                        )
                        .children(self.bot_conversation_panel_button(details, true, cx))
                        .child(
                            bot_button("bot-refresh-tasks", tr!("Refresh tasks"), busy)
                                .ghost()
                                .loading(busy)
                                .on_click(
                                    cx.listener(|this, _, _, cx| this.load_bot_tasks(false, cx)),
                                ),
                        ),
                ),
        );
        if self.bots.tasks.is_empty() && !busy {
            page = page.child(bot_card(cx).child(bot_meta(tr!("No background tasks yet."), cx)));
        }
        let (active, finished): (Vec<_>, Vec<_>) = self
            .bots
            .tasks
            .iter()
            .partition(|task| task.state.outcome.is_none());
        for (label, tasks) in [
            (tr!("Active tasks"), active),
            (tr!("Finished tasks"), finished),
        ] {
            if !tasks.is_empty() {
                page = page.child(
                    v_flex()
                        .gap(px(8.))
                        .child(bot_section_heading(label))
                        .children(
                            tasks
                                .into_iter()
                                .map(|task| self.render_background_bot_task_card(task, cx)),
                        ),
                );
            }
        }
        if self.bots.task_more.is_some() {
            page = page.child(
                bot_button("bot-more-tasks", tr!("Older tasks"), busy)
                    .on_click(cx.listener(|this, _, _, cx| this.load_bot_tasks(true, cx))),
            );
        }
        page.into_any_element()
    }

    fn render_background_bot_task_card(
        &self,
        task: &TaskCard,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let id = &task.id;
        let busy = self.bots.busy;
        let task_thread = task.thread_id.clone();
        let origin = task.source_thread_id.clone();
        let open_id = id.clone();
        let return_id = id.clone();
        let open_origin = origin.clone();
        let return_task = task_thread.clone();
        let mut controls = h_flex()
            .gap(px(7.))
            .flex_wrap()
            .child(
                bot_button(
                    SharedString::from(format!("bot-task-open-{id}")),
                    tr!("Open task"),
                    busy || !self.threads.contains_key(&task_thread),
                )
                .ghost()
                .on_click(cx.listener(move |this, _, window, cx| {
                    if this.workspace_task_card(&open_id, &task_thread, &open_origin) {
                        this.open(task_thread.clone(), window, cx);
                    } else {
                        this.open_thread_from_page(task_thread.clone(), window, cx);
                    }
                })),
            )
            .child(
                bot_button(
                    SharedString::from(format!("bot-task-origin-{id}")),
                    tr!("Open original conversation"),
                    busy || !self.threads.contains_key(&origin),
                )
                .ghost()
                .on_click(cx.listener(move |this, _, window, cx| {
                    if this.workspace_task_card(&return_id, &return_task, &origin) {
                        this.open_workspace_thread(origin.clone(), window, cx);
                    } else {
                        this.open_thread_from_page(origin.clone(), window, cx);
                    }
                })),
            );
        let mut row = bot_card(cx).child(
            h_flex()
                .gap(px(8.))
                .flex_wrap()
                .child(bot_section_heading(task.title.clone()))
                .child(bot_status_chip(task.state.label(), cx)),
        );
        if task.state.outcome.is_some() {
            let result_id = id.clone();
            controls = controls.child(
                bot_button(
                    SharedString::from(format!("bot-task-result-{id}")),
                    tr!("Read task result"),
                    busy,
                )
                .ghost()
                .on_click(
                    cx.listener(move |this, _, _, cx| this.load_task_result(result_id.clone(), cx)),
                ),
            );
            let retry_id = id.clone();
            let revision = task.revision;
            controls = controls.child(
                bot_button(
                    SharedString::from(format!("bot-task-retry-{id}")),
                    tr!("Start another task run"),
                    busy,
                )
                .ghost()
                .on_click(cx.listener(move |this, _, window, cx| {
                    this.edit_bot(
                        Edit::TaskRetry(retry_id.clone(), revision),
                        String::new(),
                        window,
                        cx,
                    )
                })),
            );
        } else {
            let to = id.clone();
            let stop = json!({ "taskId": id, "expectedRevision": task.revision });
            controls = controls
                .child(
                    bot_button(
                        SharedString::from(format!("bot-task-send-{id}")),
                        tr!("Send instruction"),
                        busy,
                    )
                    .ghost()
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.edit_bot(Edit::TaskWrite(to.clone()), String::new(), window, cx)
                    })),
                )
                .child(
                    bot_button(
                        SharedString::from(format!("bot-task-stop-{id}")),
                        tr!("Stop task"),
                        busy,
                    )
                    .ghost()
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.bot_write("bots.tasks.cancel", stop.clone(), After::Tasks, window, cx)
                    })),
                );
        }
        row = row.child(controls);
        if let Some((_, result)) = self
            .bots
            .task_result
            .as_ref()
            .filter(|(selected, _)| selected == id)
        {
            row = row.child(
                div()
                    .id("bot-task-full-result")
                    .test_support()
                    .a11y_role(gpui_kit::Role::GenericContainer)
                    .aria_label(result.text.clone())
                    .child(result.text.clone()),
            );
            if !result.whole {
                row = row.child(bot_meta(tr!("The full result is unavailable."), cx));
            }
        } else if let Some(outcome) = &task.state.outcome {
            if !outcome.summary.is_empty() {
                row = row.child(bot_meta(outcome.summary.clone(), cx));
            }
        }
        row.into_any_element()
    }
}

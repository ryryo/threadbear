use super::*;
use std::collections::HashSet;
use std::time::Duration;
use threadbear_core::reducer::{ApprovalRequest, ApprovalText};

const TASK_APPROVALS: &str = "bots.taskApprovals";

#[derive(Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Card {
    task_id: String,
    task_title: String,
    thread_id: String,
    cwd: Option<String>,
    event: Value,
}

#[derive(Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
enum PromptKind {
    Question,
    Secret,
    Approval,
}

#[derive(Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Prompt {
    task_id: String,
    task_title: String,
    kind: PromptKind,
}

#[derive(Default, PartialEq, Deserialize)]
struct Overview {
    cards: Vec<Card>,
    prompts: Vec<Prompt>,
}

pub(super) struct Selection {
    pub(super) id: String,
    overview: Overview,
    answering: HashSet<String>,
    opening: Option<String>,
    error: Option<String>,
}

impl Threadbear {
    pub(super) fn watch_task_approvals(
        &self,
        target: TaskViewTarget,
        generation: u64,
        cx: &mut Context<Self>,
    ) {
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            let Ok(value) = call(
                client.clone(),
                TASK_APPROVALS,
                json!({ "action": "select", "target": target }),
            )
            .await
            else {
                return;
            };
            let Some(id) = value["selectionId"].as_str().map(str::to_owned) else {
                return;
            };
            let accepted = this
                .update(cx, |this, _| {
                    if this.bots.task_view.generation != generation
                        || !this.original_task_view_visible()
                    {
                        return false;
                    }
                    let Some(view) = this.bots.task_view.view.as_mut() else {
                        return false;
                    };
                    view.approvals = Some(Selection {
                        id: id.clone(),
                        overview: Overview::default(),
                        answering: HashSet::new(),
                        opening: None,
                        error: None,
                    });
                    true
                })
                .unwrap_or(false);
            if accepted {
                loop {
                    let reply = call(
                        client.clone(),
                        TASK_APPROVALS,
                        json!({ "action": "inspect", "selectionId": id }),
                    )
                    .await;
                    let reading = this
                        .update(cx, |this, cx| {
                            if this.bots.task_view.generation != generation
                                || !this.original_task_view_visible()
                            {
                                return false;
                            }
                            let selected = this
                                .bots
                                .task_view
                                .view
                                .as_mut()
                                .and_then(|view| view.approvals.as_mut());
                            let Some(selected) = selected.filter(|selected| selected.id == id)
                            else {
                                return false;
                            };
                            let Some(overview) = reply
                                .ok()
                                .and_then(|value| serde_json::from_value::<Overview>(value).ok())
                            else {
                                selected.overview = Overview::default();
                                cx.notify();
                                return false;
                            };
                            if selected.overview != overview {
                                selected.overview = overview;
                                cx.notify();
                            }
                            true
                        })
                        .unwrap_or(false);
                    if !reading {
                        break;
                    }
                    cx.background_executor().timer(Duration::from_secs(1)).await;
                }
            }
            let _ = call(
                client,
                TASK_APPROVALS,
                json!({ "action": "clear", "selectionId": id }),
            )
            .await;
        })
        .detach();
    }

    pub(super) fn clear_task_approvals(&self, id: String, cx: &mut Context<Self>) {
        let client = self.client.clone();
        cx.spawn(async move |_, _| {
            let _ = call(
                client,
                TASK_APPROVALS,
                json!({ "action": "clear", "selectionId": id }),
            )
            .await;
        })
        .detach();
    }

    fn answer_task_approval(
        &mut self,
        card: Card,
        approval_id: String,
        decision: &'static str,
        cx: &mut Context<Self>,
    ) {
        if !self.original_task_view_visible() || self.has_thread_panel(&card.thread_id, cx) {
            return;
        }
        let selected = self
            .bots
            .task_view
            .view
            .as_mut()
            .and_then(|view| view.approvals.as_mut());
        let Some(selected) = selected.filter(|selected| selected.overview.cards.contains(&card))
        else {
            return;
        };
        if !selected.answering.insert(approval_id.clone()) {
            return;
        }
        let id = selected.id.clone();
        selected.error = None;
        let client = self.client.clone();
        cx.notify();
        cx.spawn(async move |this, cx| {
            let reply = call(client, TASK_APPROVALS, json!({ "action": "respond", "selectionId": id,
                "taskId": card.task_id, "executionThreadId": card.thread_id, "approvalId": approval_id, "decision": decision })).await;
            this.update(cx, |this, cx| {
                let selected = this.bots.task_view.view.as_mut().and_then(|view| view.approvals.as_mut());
                let Some(selected) = selected.filter(|selected| selected.id == id) else { return; };
                selected.answering.remove(&approval_id);
                match reply {
                    Ok(_) => { selected.overview.cards.retain(|other| other != &card); }
                    Err(error) => selected.error = Some(error.message),
                }
                cx.notify();
            }).ok();
        }).detach();
    }

    fn open_task_prompt(&mut self, prompt: Prompt, window: &mut Window, cx: &mut Context<Self>) {
        if !self.original_task_view_visible() {
            return;
        }
        let selected = self
            .bots
            .task_view
            .view
            .as_mut()
            .and_then(|view| view.approvals.as_mut());
        let Some(selected) = selected.filter(|selected| {
            selected.overview.prompts.contains(&prompt) && selected.opening.is_none()
        }) else {
            return;
        };
        selected.opening = Some(prompt.task_id.clone());
        selected.error = None;
        let id = selected.id.clone();
        let client = self.client.clone();
        cx.notify();
        cx.spawn_in(window, async move |this, cx| {
            let result = call(
                client,
                TASK_APPROVALS,
                json!({ "action": "open", "selectionId": id, "taskId": prompt.task_id }),
            )
            .await;
            this.update_in(cx, |this, window, cx| {
                if !this.original_task_view_visible() {
                    return;
                }
                let selected = this
                    .bots
                    .task_view
                    .view
                    .as_mut()
                    .and_then(|view| view.approvals.as_mut());
                let Some(selected) = selected.filter(|selected| selected.id == id) else {
                    return;
                };
                selected.opening = None;
                let thread = result
                    .as_ref()
                    .ok()
                    .and_then(|reply| reply["threadId"].as_str())
                    .filter(|thread| {
                        this.threads.get(*thread).is_some_and(|summary| {
                            summary.runner_id.is_none()
                                && summary.moving.is_none()
                                && summary.bot_link.as_ref().is_some_and(|link| {
                                    link.task_id.as_deref() == Some(prompt.task_id.as_str())
                                })
                        })
                    });
                if let Some(thread) = thread {
                    if this.has_thread_panel(thread, cx) {
                        this.open_thread_in_panel(thread.to_owned(), cx);
                    } else {
                        this.open_thread_from_page(thread.to_owned(), window, cx);
                    }
                } else {
                    selected.error = Some(
                        result
                            .err()
                            .map(|error| error.message)
                            .unwrap_or_else(|| tr!("Could not open the task.").into()),
                    );
                    cx.notify();
                }
            })
            .ok();
        })
        .detach();
    }

    pub(crate) fn render_task_approvals(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        if !self.original_task_view_visible() {
            return None;
        }
        let selected = self.bots.task_view.view.as_ref()?.approvals.as_ref()?;
        let cards: Vec<_> = selected
            .overview
            .cards
            .iter()
            .filter_map(|card| {
                if self.has_thread_panel(&card.thread_id, cx) {
                    return None;
                }
                Some((card, ApprovalRequest::decode(&card.event)?))
            })
            .collect();
        if cards.is_empty() && selected.overview.prompts.is_empty() && selected.error.is_none() {
            return None;
        }
        let mut list = v_flex()
            .id("native-task-approvals")
            .max_h(px(250.))
            .overflow_y_scroll()
            .gap(px(8.))
            .p(px(8.));
        for (index, (card, request)) in cards.into_iter().enumerate() {
            let busy = selected.answering.contains(&request.approval_id);
            let actions =
                [("allow", tr!("Allow")), ("deny", tr!("Deny"))].map(|(decision, label)| {
                    let card = card.clone();
                    let approval = request.approval_id.clone();
                    bot_button(
                        SharedString::from(format!("{decision}-task-approval-{approval}")),
                        label,
                        busy,
                    )
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.answer_task_approval(card.clone(), approval.clone(), decision, cx)
                    }))
                });
            list = list.child(
                v_flex()
                    .gap(px(6.))
                    .p(px(10.))
                    .border_1()
                    .border_color(cx.theme().border)
                    .child(card.task_title.clone())
                    .child(ApprovalText::title(&request))
                    .child(
                        div()
                            .id(SharedString::from(format!(
                                "task-approval-body-{}",
                                request.approval_id
                            )))
                            .max_h(px(135.))
                            .overflow_y_scroll()
                            .children(card.cwd.as_deref().map(ApprovalText::shown))
                            .children(card.event["reason"].as_str().map(ApprovalText::shown))
                            .child(crate::rows::approval_payload(
                                index,
                                0,
                                &request,
                                card.cwd.as_deref(),
                                cx,
                            )),
                    )
                    .child(h_flex().gap(px(8.)).flex_wrap().children(actions)),
            );
        }
        for prompt in &selected.overview.prompts {
            let status = match prompt.kind {
                PromptKind::Question => tr!("Waiting for your answer"),
                PromptKind::Secret => tr!("Waiting for a secret"),
                PromptKind::Approval => tr!("Waiting for your approval"),
            };
            let prompt = prompt.clone();
            list = list.child(
                h_flex()
                    .flex_wrap()
                    .gap(px(8.))
                    .child(prompt.task_title.clone())
                    .child(status)
                    .child(
                        bot_button(
                            SharedString::from(format!("task-prompt-{}", prompt.task_id)),
                            tr!("Open task to respond"),
                            selected.opening.is_some(),
                        )
                        .on_click(cx.listener(
                            move |this, _, window, cx| {
                                this.open_task_prompt(prompt.clone(), window, cx)
                            },
                        )),
                    ),
            );
        }
        Some(list.children(selected.error.clone()).into_any_element())
    }
}

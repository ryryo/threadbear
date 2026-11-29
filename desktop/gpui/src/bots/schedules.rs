use super::*;
use crate::web_runtime::{self, Engine};
use futures::StreamExt as _;
use gpui_kit::component::WindowExt as _;
use std::rc::Rc;
use threadbear_core::web_runtime::State;
use threadbear_web::{PanelKind, PanelPage};

#[derive(Clone, serde::Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub(super) enum ScheduleTarget {
    Conversation {
        bot_id: String,
        conversation_id: String,
        thread_id: String,
    },
    Group {
        group_id: String,
    },
}

#[derive(Default)]
pub(super) struct SchedulePanel {
    pub(super) available: bool,
    current: Option<Selection>,
    generation: u64,
}

struct Selection {
    target: ScheduleTarget,
    label: String,
    session: u64,
    revision: u64,
    phase: Phase,
    _runtime: Subscription,
}

enum Phase {
    Starting,
    Opening,
    Address(profile_panel::Lease),
    Page {
        lease: String,
        page: Rc<PanelPage>,
        _events: Task<()>,
        _keys: Subscription,
    },
    Native(String),
}

impl ScheduleTarget {
    pub(super) fn visible(&self, app: &Threadbear) -> bool {
        if app.home_page() != Some(SidebarMode::Bots)
            || app.open_project().is_some()
            || app.bots.show_schedules
            || app.bots.show_teams
            || app.bots.workspace_move.visible
            || app.bots.editor.is_some()
            || !app.bots.available
            || !app.bots.schedules_available
        {
            return false;
        }
        match self {
            Self::Group { group_id } => app.original_group_memory_selected(group_id),
            Self::Conversation {
                bot_id,
                conversation_id,
                thread_id,
            } => {
                !app.bots.groups.visible
                    && app.bots.tab == Tab::Conversations
                    && app.bots.selected.as_ref() == Some(bot_id)
                    && app.bots.detail.as_ref().is_some_and(|detail| {
                        &detail.bot.id == bot_id
                            && detail.bot.archived_at.is_none()
                            && detail.conversations.iter().any(|row| {
                                &row.thread_id == thread_id
                                    && row.id.as_ref() == Some(conversation_id)
                            })
                    })
                    && app.threads.get(thread_id).is_some_and(|thread| {
                        !thread.is_remote()
                            && thread.moving.is_none()
                            && thread.archived_at.is_none()
                            && thread.bot_link.as_ref().is_some_and(|link| {
                                &link.bot_id == bot_id
                                    && &link.conversation_id == conversation_id
                                    && link.group_id.is_none()
                                    && link.task_id.is_none()
                            })
                    })
            }
        }
    }
}

impl Threadbear {
    #[cfg(feature = "automation")]
    pub(crate) fn schedule_page_for_automation(&self) -> Option<Rc<PanelPage>> {
        if !self.selected_schedule_visible() {
            return None;
        }
        if let Phase::Page { page, .. } = &self.bots.schedule_panel.current.as_ref()?.phase {
            if !page.hidden() {
                return Some(page.clone());
            }
        }
        None
    }

    pub(super) fn open_selected_schedules(
        &mut self,
        target: ScheduleTarget,
        label: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.bots.busy || !target.visible(self) || self.bots.schedule_panel.current.is_some() {
            return;
        }
        let runtime = web_runtime::runtime(cx).filter(|runtime| {
            let runtime = runtime.read(cx);
            runtime.state == State::Ready && !matches!(runtime.engine, Engine::Failed(_))
        });
        let session = self.client.connected_session();
        let available = self.bots.schedule_panel.available
            && window.window_handle() == self.main_window
            && crate::web_panels::native_view(window).is_some();
        if let (true, Some(runtime), Some(session)) = (available, runtime, session) {
            let watch = cx.observe(&runtime, |_, _, cx| cx.notify());
            self.bots.schedule_panel.generation += 1;
            self.bots.schedule_panel.current = Some(Selection {
                target,
                label,
                session,
                revision: self.bots.view_revision,
                phase: Phase::Starting,
                _runtime: watch,
            });
            cx.notify();
            return;
        }
        self.edit_bot_schedule(json!(target), label, None, window, cx);
    }

    fn selected_schedule_visible(&self) -> bool {
        self.bots
            .schedule_panel
            .current
            .as_ref()
            .is_some_and(|view| {
                self.bots.schedule_panel.available
                    && self.client.connected_session() == Some(view.session)
                    && self.bots.view_revision == view.revision
                    && view.target.visible(self)
            })
    }

    pub(super) fn dismiss_schedule_panel(&mut self, cx: &mut Context<Self>) {
        let Some(view) = self.bots.schedule_panel.current.take() else {
            return;
        };
        self.bots.schedule_panel.generation += 1;
        match view.phase {
            Phase::Address(lease) => self.revoke_profile(lease.id, None, cx),
            Phase::Page { lease, page, .. } => {
                page.set_hidden(true);
                self.revoke_profile(lease, None, cx);
            }
            _ => {}
        }
        cx.notify();
    }

    fn request_schedule_lease(&mut self, cx: &mut Context<Self>) {
        let Some(view) = &mut self.bots.schedule_panel.current else {
            return;
        };
        view.phase = Phase::Opening;
        let params = json!({ "scheduleTarget": view.target });
        let generation = self.bots.schedule_panel.generation;
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            let result = call(client.clone(), "bots.profilePanel.open", params)
                .await
                .map_err(|error| error.message)
                .and_then(|value| {
                    serde_json::from_value::<profile_panel::Lease>(value)
                        .map_err(|_| tr!("Scheduled Tasks are unavailable.").to_owned())
                });
            let accepted = this
                .update(cx, |this, cx| {
                    if this.bots.schedule_panel.generation != generation
                        || !this.selected_schedule_visible()
                    {
                        return false;
                    }
                    let Some(view) = &mut this.bots.schedule_panel.current else {
                        return false;
                    };
                    view.phase = match &result {
                        Ok(lease) => Phase::Address(lease.clone()),
                        Err(error) => Phase::Native(error.clone()),
                    };
                    cx.notify();
                    true
                })
                .unwrap_or(false);
            if !accepted {
                if let Ok(lease) = result {
                    let _ =
                        call(client, "bots.profilePanel.close", json!({ "id": lease.id })).await;
                }
            }
        })
        .detach();
    }

    fn mount_schedule_page(&mut self, window: &Window, cx: &mut Context<Self>) {
        let Some(view) = &mut self.bots.schedule_panel.current else {
            return;
        };
        let Phase::Address(lease) = &view.phase else {
            return;
        };
        let id = lease.id.clone();
        let language = threadbear_core::i18n::active_locale().name();
        let theme = if cx.theme().mode.is_dark() {
            "dark"
        } else {
            "light"
        };
        // Use the native view directly, not the public URL panel's external
        // opener. Neither the capability nor navigation events leave the app.
        let opened = lease
            .address(language, theme, "/schedule-panel")
            .zip(crate::web_panels::native_view(window))
            .and_then(|(address, parent)| {
                let (path, _) = address.split_once('#')?;
                let (page, events) = PanelPage::open(parent, &address, PanelKind::Patch).ok()?;
                Some((page, events, path.to_owned()))
            });
        if let Some((page, mut events, path)) = opened {
            let page = Rc::new(page);
            let weak = Rc::downgrade(&page);
            let keys = cx.intercept_keystrokes(move |event, _, cx| {
                let Some(page) = weak.upgrade().filter(|p| !p.hidden() && p.has_keyboard()) else {
                    return;
                };
                let m = &event.keystroke.modifiers;
                if !m.platform || m.control || m.alt || m.function {
                    return;
                }
                let command = match (event.keystroke.key.as_str(), m.shift) {
                    ("c", false) => "copy",
                    ("x", false) => "cut",
                    ("v", false) => "paste",
                    ("a", false) => "selectAll",
                    ("z", false) => "undo",
                    ("z", true) => "redo",
                    _ => return,
                };
                page.edit(command);
                cx.stop_propagation();
            });
            let watched = Rc::downgrade(&page);
            let watched_id = id.clone();
            let events = cx.spawn(async move |this, cx| {
                while let Some(event) = events.next().await {
                    let Some(page) = watched.upgrade() else {
                        break;
                    };
                    let address = page.address();
                    let address = address
                        .split_once('#')
                        .map_or(address.as_str(), |(path, _)| path);
                    let left = matches!(event, threadbear_web::PanelEvent::Leave(_))
                        || (!address.is_empty() && address != "about:blank" && address != path);
                    if this
                        .update(cx, |this, cx| {
                            if left {
                                this.fail_schedule_page(&watched_id, cx);
                            }
                            cx.notify();
                        })
                        .is_err()
                        || left
                    {
                        break;
                    }
                }
            });
            view.phase = Phase::Page {
                lease: id.clone(),
                page,
                _events: events,
                _keys: keys,
            };
            cx.spawn(async move |this, cx| {
                cx.background_executor()
                    .timer(std::time::Duration::from_secs(12))
                    .await;
                let _ = this.update(cx, |this, cx| this.check_schedule_page(&id, cx));
            })
            .detach();
        } else {
            view.phase = Phase::Native(tr!("The Scheduled Tasks panel could not open.").into());
            self.revoke_profile(id, None, cx);
        }
    }

    fn check_schedule_page(&mut self, id: &str, cx: &mut Context<Self>) {
        let bad = self.bots.schedule_panel.current.as_ref().is_some_and(|view| {
            matches!(&view.phase, Phase::Page { lease, page, .. } if lease == id && page.title() != "Threadbear Scheduled Tasks")
        });
        if bad {
            self.fail_schedule_page(id, cx);
        }
    }

    fn fail_schedule_page(&mut self, id: &str, cx: &mut Context<Self>) {
        let Some(view) = &mut self.bots.schedule_panel.current else {
            return;
        };
        match &view.phase {
            Phase::Page { lease, page, .. } if lease == id => page.set_hidden(true),
            _ => return,
        }
        view.phase = Phase::Native(tr!("The Scheduled Tasks panel could not open.").into());
        self.revoke_profile(id.to_owned(), None, cx);
        cx.notify();
    }

    pub(super) fn render_selected_schedules(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        self.bots.schedule_panel.current.as_ref()?;
        if !self.selected_schedule_visible() {
            self.dismiss_schedule_panel(cx);
            return None;
        }
        if self
            .bots
            .schedule_panel
            .current
            .as_ref()
            .is_some_and(|view| matches!(view.phase, Phase::Starting))
        {
            let running = web_runtime::runtime(cx).and_then(|runtime| {
                let ready = runtime.read(cx).state == State::Ready;
                if ready && runtime.update(cx, |runtime, cx| runtime.ensure_engine(cx)) {
                    return Some(true);
                }
                (ready
                    && matches!(
                        runtime.read(cx).engine,
                        Engine::Starting | Engine::Waiting(_)
                    ))
                .then_some(false)
            });
            match running {
                Some(true) => self.request_schedule_lease(cx),
                Some(false) => {}
                None => {
                    self.bots.schedule_panel.current.as_mut()?.phase =
                        Phase::Native(tr!("The web runtime is unavailable.").into())
                }
            }
        }
        self.mount_schedule_page(window, cx);
        let view = self.bots.schedule_panel.current.as_ref()?;
        let body = match &view.phase {
            Phase::Page { page, .. } => {
                let page = page.clone();
                let side = self.side.read(cx);
                let covered = self.share_popover.is_some()
                    || self.anything.is_some()
                    || side.viewer.is_open()
                    || side.menu.is_some()
                    || self.open_menu_at().is_some();
                canvas(
                    move |bounds, window, cx| {
                        let blocked = covered
                            || window.has_active_dialog(cx)
                            || window.has_active_sheet(cx)
                            || !crate::media_view::open_menus(window, cx).is_empty()
                            || bounds.size.width < px(1.)
                            || bounds.size.height < px(1.);
                        if !blocked {
                            page.set_bounds(
                                f32::from(bounds.origin.x),
                                f32::from(bounds.origin.y),
                                f32::from(bounds.size.width),
                                f32::from(bounds.size.height),
                                f32::from(window.viewport_size().height),
                            );
                        }
                        page.set_hidden(blocked);
                    },
                    |_, _, _, _| {},
                )
                .size_full()
                .into_any_element()
            }
            Phase::Native(why) => v_flex()
                .gap(px(8.))
                .child(why.clone())
                .child(
                    bot_button(
                        "bot-schedule-native",
                        tr!("Create a schedule in the native editor"),
                        false,
                    )
                    .on_click(cx.listener(|this, _, window, cx| {
                        if !this.selected_schedule_visible() {
                            return;
                        }
                        if let Some(view) = this.bots.schedule_panel.current.as_ref() {
                            let (target, label) = (json!(view.target), view.label.clone());
                            this.dismiss_schedule_panel(cx);
                            this.edit_bot_schedule(target, label, None, window, cx);
                        }
                    })),
                )
                .into_any_element(),
            _ => div()
                .child(tr!("Opening Scheduled Tasks…"))
                .into_any_element(),
        };
        Some(
            v_flex()
                .id("bot-original-schedules")
                .size_full()
                .gap(px(8.))
                .p(px(16.))
                .child(
                    bot_button("bot-schedule-close", tr!("Close Scheduled Tasks"), false).on_click(
                        cx.listener(|this, _, window, cx| {
                            crate::web_panels::keyboard_to_app(window);
                            this.dismiss_schedule_panel(cx);
                        }),
                    ),
                )
                .child(div().flex_1().min_h_0().child(body))
                .into_any_element(),
        )
    }

    pub(super) fn open_bot_schedules(&mut self, cx: &mut Context<Self>) {
        self.bots.workspace_move.visible = false;
        self.bots.show_schedules = true;
        self.bots.groups.visible = false;
        self.bots.show_teams = false;
        self.load_bot_schedules(cx);
    }

    pub(crate) fn load_bot_schedules(&mut self, cx: &mut Context<Self>) {
        self.bot_schedule_call("bots.schedules.list", json!({}), cx);
    }

    fn bot_schedule_call(&mut self, method: &'static str, params: Value, cx: &mut Context<Self>) {
        if self.bots.busy {
            return;
        }
        let client = self.client.clone();
        self.bots.busy = true;
        self.bots.error = None;
        cx.notify();
        cx.spawn(async move |this, cx| {
            let result = call(client, method, params).await;
            this.update(cx, |this, cx| {
                this.bots.busy = false;
                match result {
                    Ok(value) if method == "bots.schedules.list" => {
                        this.bots.schedule_rows =
                            value["schedules"].as_array().cloned().unwrap_or_default();
                    }
                    Ok(_) => this.load_bot_schedules(cx),
                    Err(error) => this.bots.error = Some(error.message),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn scheduled_bot_label(&self, target: &Value) -> String {
        if let Some(id) = target["threadId"].as_str() {
            return self
                .threads
                .get(id)
                .map_or_else(|| "Bot conversation".into(), |thread| thread.title.clone());
        }
        if let Some(id) = target["botId"].as_str() {
            let name = self
                .bots
                .list
                .iter()
                .find(|bot| bot.id == id)
                .map_or("Bot", |bot| bot.name.as_str());
            return format!("New conversation with {name}");
        }
        self.group_title(target["groupId"].as_str().unwrap_or_default())
            .unwrap_or("Bot Group")
            .to_owned()
    }

    pub(super) fn render_bot_schedules(&self, cx: &mut Context<Self>) -> AnyElement {
        let busy = self.bots.busy;
        let mut page = v_flex().gap(px(12.)).max_w(px(720.)).child(
            div()
                .text_size(px(24.))
                .font_weight(FontWeight::SEMIBOLD)
                .child("Bot schedules"),
        );
        for row in &self.bots.schedule_rows {
            let Some(id) = row["id"].as_str() else {
                continue;
            };
            let id = id.to_owned();
            let target = row["botTarget"].clone();
            let title = row["title"]
                .as_str()
                .unwrap_or("Scheduled message")
                .to_owned();
            let label = row["botTargetLabel"]
                .as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| self.scheduled_bot_label(&target));
            let target_line = label.clone();
            let saved = row.clone();
            let finished = row["finishedAt"].is_string();
            let paused = row["paused"] == true;
            let when = if finished {
                tr!("Finished")
            } else if paused {
                tr!("Paused")
            } else {
                row["whenText"].as_str().unwrap_or_default()
            };
            let exact = !row["botTiming"].is_null();
            let mut actions = h_flex().gap(px(6.)).flex_wrap();
            if !exact {
                actions = actions.child(
                    bot_button(
                        SharedString::from(format!("bot-schedule-edit-{id}")),
                        "Edit schedule",
                        busy,
                    )
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.edit_bot_schedule(
                            target.clone(),
                            label.clone(),
                            Some(&saved),
                            window,
                            cx,
                        )
                    })),
                );
            }
            for (name, method, params) in [
                ("Run now", "bots.schedules.run", json!({ "scheduleId": id })),
                (
                    if row["paused"] == true {
                        "Resume schedule"
                    } else {
                        "Pause schedule"
                    },
                    "bots.schedules.update",
                    json!({ "scheduleId": id, "paused": row["paused"] != true, "expectedUpdatedAt": row["updatedAt"] }),
                ),
                (
                    "Delete schedule",
                    "bots.schedules.delete",
                    json!({ "scheduleId": id }),
                ),
            ] {
                if exact
                    && (finished || (paused && method == "bots.schedules.run"))
                    && method != "bots.schedules.delete"
                {
                    continue;
                }
                actions = actions.child(
                    bot_button(SharedString::from(format!("{method}-{id}")), name, busy).on_click(
                        cx.listener(move |this, _, _, cx| {
                            this.bot_schedule_call(method, params.clone(), cx)
                        }),
                    ),
                );
            }
            page = page.child(
                v_flex()
                    .gap(px(5.))
                    .child(title)
                    .child(target_line)
                    .child(when.to_owned())
                    .when(exact, |row| row.child(tr!("Edit exact timing from Scheduled Tasks on its Bot conversation or Group.")))
                    .children(row["lastRun"]["note"].as_str().map(str::to_owned))
                    .child(actions),
            );
        }
        if self.bots.schedule_rows.is_empty() && !busy {
            page = page.child("Create a schedule from a Bot conversation or Group.");
        }
        page.into_any_element()
    }
}

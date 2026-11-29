use super::*;

const PANEL: &str = "bot.original-profile";

#[derive(Default)]
pub(super) struct ProfilePanel {
    pub(super) available: bool,
    pub(super) creation_available: bool,
    pub(super) group_memory_available: bool,
    pub(super) group_settings_available: bool,
    current: Option<View>,
    opening_created_bot: Option<CreationReceipt>,
}

struct CreationReceipt {
    bot: String,
    lease: String,
    operation: String,
}

#[derive(Clone, Deserialize)]
pub(super) struct Lease {
    pub(super) id: String,
    url: String,
}

struct View {
    id: String,
    connected: u64,
    target: Target,
    panel: ThreadSummary,
}

enum Target {
    Profile(String),
    Creation,
    GroupMemory { id: String, selection: u64 },
    GroupSettings(String),
}

impl ProfilePanel {
    pub(super) fn active(&self) -> bool {
        self.current.is_some()
    }

    pub(super) fn creating(&self) -> bool {
        self.current
            .as_ref()
            .is_some_and(|view| matches!(view.target, Target::Creation))
    }

    pub(super) fn group_memory(&self) -> Option<&str> {
        match &self.current.as_ref()?.target {
            Target::GroupMemory { id, .. } => Some(id),
            _ => None,
        }
    }

    pub(super) fn group_settings(&self) -> Option<&str> {
        match &self.current.as_ref()?.target {
            Target::GroupSettings(id) => Some(id),
            _ => None,
        }
    }

    pub(super) fn group_settings_editor(&self) -> Option<(&str, &str)> {
        Some((self.group_settings()?, self.current.as_ref()?.id.as_str()))
    }

    pub(super) fn disconnected(&self, connected: Option<u64>) -> bool {
        self.current.as_ref().is_some_and(|view| {
            matches!(
                view.target,
                Target::GroupSettings(_) | Target::GroupMemory { .. }
            ) && Some(view.connected) != connected
        })
    }
}

impl Target {
    fn path(&self) -> &'static str {
        match self {
            Self::Profile(_) => "/",
            Self::Creation => "/create",
            Self::GroupMemory { .. } => "/group-memory",
            Self::GroupSettings(_) => "/group-settings",
        }
    }

    fn visible(&self, app: &Threadbear) -> bool {
        app.home_page() == Some(SidebarMode::Bots)
            && app.open_project().is_none()
            && match self {
                Self::Profile(id) => {
                    app.bots.selected.as_ref() == Some(id)
                        && app.bots.tab == Tab::Settings
                        && !app.bots.groups.visible
                }
                Self::Creation => !app.bots.groups.visible,
                Self::GroupMemory { id, selection } => {
                    app.original_group_memory_view(id) == Some(*selection)
                }
                Self::GroupSettings(id) => {
                    app.bots.profile_panel.group_settings_available
                        && app.original_group_memory_selected(id)
                }
            }
    }
}

impl Lease {
    pub(super) fn address(&self, language: &str, theme: &str, path: &str) -> Option<String> {
        let (url, fragment) = self.url.split_once('#')?;
        let port: u16 = url
            .strip_prefix("http://127.0.0.1:")?
            .strip_suffix(path)?
            .parse()
            .ok()?;
        if port == 0
            || fragment != self.id
            || fragment.len() != 64
            || !fragment
                .bytes()
                .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
        {
            return None;
        }
        Some(format!(
            "http://127.0.0.1:{port}{path}?lang={language}&theme={theme}#{fragment}"
        ))
    }
}

impl Threadbear {
    pub(super) fn open_original_profile(&mut self, cx: &mut Context<Self>) {
        let Some(detail) = &self.bots.detail else {
            return;
        };
        if self.bots.busy || !self.bots.profile_panel.available || detail.bot.archived_at.is_some()
        {
            return;
        }
        self.open_bot_panel(Target::Profile(detail.bot.id.clone()), cx);
    }

    pub(super) fn open_original_creation(&mut self, cx: &mut Context<Self>) {
        if !self.bots.busy && self.bots.profile_panel.creation_available {
            self.open_bot_panel(Target::Creation, cx);
        }
    }

    pub(super) fn open_original_group_memory(&mut self, id: String, cx: &mut Context<Self>) {
        if self.bots.busy || self.bots.profile_panel.active() {
            return;
        }
        let Some(selection) = self.original_group_memory_view(&id) else {
            return;
        };
        self.open_bot_panel(Target::GroupMemory { id, selection }, cx);
    }

    pub(super) fn open_original_group_settings(&mut self, id: String, cx: &mut Context<Self>) {
        let target = Target::GroupSettings(id);
        if !self.bots.busy && target.visible(self) {
            self.open_bot_panel(target, cx);
        }
    }

    fn open_bot_panel(&mut self, target: Target, cx: &mut Context<Self>) {
        let Some(connected) = self.client.connected_session() else {
            return;
        };
        let revision = self.bots.view_revision;
        let selected = self.bots.selected.clone();
        let client = self.client.clone();
        self.bots.busy = true;
        self.bots.error = None;
        cx.notify();
        cx.spawn(async move |this, cx| {
            let params = match &target {
                Target::Profile(id) => json!({ "botId": id }),
                Target::Creation => json!({ "create": true }),
                Target::GroupMemory { id, .. } => json!({ "groupId": id }),
                Target::GroupSettings(id) => json!({ "groupSettings": { "groupId": id } }),
            };
            let result = call(client, "bots.profilePanel.open", params).await;
            this.update(cx, |this, cx| {
                this.bots.busy = false;
                let current = this.bots.view_revision == revision && target.visible(this)
                    && this.client.connected_session() == Some(connected)
                    && (!matches!(target, Target::Creation) || this.bots.selected == selected);
                let show_error = current || !matches!(target, Target::GroupMemory { .. });
                let value = match result {
                    Ok(value) => value,
                    Err(error) => {
                        if show_error {
                            this.bots.error = Some(error.message);
                        }
                        cx.notify();
                        return;
                    }
                };
                let Ok(lease) = serde_json::from_value::<Lease>(value) else {
                    if show_error {
                        this.bots.error = Some(tr!("Could not open the Bot profile.").into());
                    }
                    cx.notify();
                    return;
                };
                if current {
                    let language = threadbear_core::i18n::active_locale().name();
                    let theme = if cx.theme().mode.is_dark() { "dark" } else { "light" };
                    if let Some(address) = lease.address(language, theme, target.path()) {
                        let title = match &target {
                            Target::Profile(_) => tr!("Profile"),
                            Target::Creation => tr!("New Bot"),
                            Target::GroupMemory { .. } => tr!("Group memory"),
                            Target::GroupSettings(_) => tr!("Group settings"),
                        };
                        // The existing patch URL panel renderer reads this local
                        // adapter. No thread actually owns this panel or its URL.
                        let panel = ThreadSummary {
                            panels: Some(vec![json!({ "id": PANEL, "title": title, "kind": "url", "url": address })]),
                            ..Default::default()
                        };
                        this.bots.profile_panel.current = Some(View { id: lease.id, connected, target, panel });
                        if this.bots.profile_panel.group_settings().is_some() {
                            this.read_group_folder(cx);
                        }
                        cx.notify();
                        return;
                    }
                    this.bots.error = Some(tr!("Could not open the Bot profile.").into());
                }
                this.revoke_profile(lease.id, None, cx);
                cx.notify();
            }).ok();
        }).detach();
    }

    pub(crate) fn manage_profile_memory(&mut self, params: &Value, cx: &mut Context<Self>) {
        let Some(view) = self.bots.profile_panel.current.as_ref() else {
            return;
        };
        if params["id"].as_str() != Some(view.id.as_str()) || !view.target.visible(self) {
            return;
        }
        if let Target::GroupMemory { id, .. } = &view.target {
            if params["groupId"].as_str() == Some(id.as_str()) {
                self.dismiss_bot_profile(false, cx);
            }
            return;
        }
        let Target::Profile(bot_id) = &view.target else {
            return;
        };
        let Some(detail) = &self.bots.detail else {
            return;
        };
        if self.home_page() != Some(SidebarMode::Bots)
            || self.open_project().is_some()
            || self.bots.tab != Tab::Settings
            || self.bots.selected.as_ref() != Some(bot_id)
            || &detail.bot.id != bot_id
            || params["id"].as_str() != Some(view.id.as_str())
            || params["botId"].as_str() != Some(bot_id.as_str())
        {
            return;
        }
        let id = bot_id.clone();
        self.bots.scope = Some(MemoryScope {
            kind: "bot".into(),
            id: id.clone(),
            title: detail.bot.name.clone(),
            archived: false,
        });
        self.dismiss_bot_profile(false, cx);
        self.bots.tab = Tab::Memory;
        self.load_bot(id, cx);
    }

    pub(crate) fn finish_bot_creation(&mut self, params: &Value, cx: &mut Context<Self>) {
        if self.home_page() != Some(SidebarMode::Bots)
            || self.open_project().is_some()
            || !self
                .bots
                .profile_panel
                .current
                .as_ref()
                .is_some_and(|view| {
                    matches!(view.target, Target::Creation)
                        && params["id"].as_str() == Some(view.id.as_str())
                })
        {
            return;
        }
        if let (Some(bot), Some(operation)) = (
            params["result"]["botId"].as_str(),
            params["operationId"].as_str(),
        ) {
            if self.bots.busy || self.bots.editor.is_some() {
                return;
            }
            let Some(view) = self.bots.profile_panel.current.take() else {
                return;
            };
            self.bots.profile_panel.opening_created_bot = Some(CreationReceipt {
                bot: bot.to_owned(),
                lease: view.id,
                operation: operation.to_owned(),
            });
            self.select_bot(bot.to_owned(), None, cx);
            self.bots.tab = Tab::Settings;
        } else {
            self.dismiss_bot_profile(false, cx);
        }
    }

    pub(super) fn acknowledge_opened_bot(&mut self, bot_id: &str, cx: &mut Context<Self>) {
        if self.home_page() != Some(SidebarMode::Bots)
            || self.bots.selected.as_deref() != Some(bot_id)
        {
            return;
        }
        if let Some(receipt) = self
            .bots
            .profile_panel
            .opening_created_bot
            .take_if(|receipt| receipt.bot == bot_id)
        {
            self.revoke_profile(receipt.lease, Some(receipt.operation), cx);
        }
    }

    pub(super) fn revoke_profile(
        &self,
        id: String,
        acknowledged: Option<String>,
        cx: &mut Context<Self>,
    ) {
        let client = self.client.clone();
        cx.spawn(async move |_, _| {
            let params = if let Some(operation) = acknowledged {
                json!({ "id": id, "acknowledgedCreation": operation })
            } else {
                json!({ "id": id })
            };
            let _ = call(client, "bots.profilePanel.close", params).await;
        })
        .detach();
    }

    pub(crate) fn dismiss_bot_profile(&mut self, refresh: bool, cx: &mut Context<Self>) {
        self.dismiss_schedule_panel(cx);
        let Some(view) = self.bots.profile_panel.current.take() else {
            return;
        };
        let group_settings = matches!(view.target, Target::GroupSettings(_));
        if group_settings {
            self.dismiss_original_group_folder();
            crate::web_panels::discard_owner_local_section(&view.panel, PANEL, cx);
        }
        self.revoke_profile(view.id, None, cx);
        if refresh {
            if group_settings {
                self.load_group_roster(cx);
            } else if let Some(bot) = self.bots.selected.clone() {
                self.load_bot(bot, cx);
            }
        }
        cx.notify();
    }

    pub(super) fn render_original_profile(
        &self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let body = self.bots.profile_panel.current.as_ref().and_then(|view| {
            if matches!(view.target, Target::GroupSettings(_)) {
                crate::web_panels::owner_local_section(self, &view.panel, PANEL, window, cx)
            } else {
                crate::web_panels::section(self, &view.panel, PANEL, false, window, cx)
            }
        });
        v_flex()
            .id("bot-original-profile")
            .size_full()
            .gap(px(8.))
            .p(px(16.))
            .child(
                bot_button(
                    "bot-profile-close",
                    if self.bots.profile_panel.creating() {
                        tr!("Cancel")
                    } else if self.bots.profile_panel.group_memory().is_some() {
                        tr!("Close memory")
                    } else if self.bots.profile_panel.group_settings().is_some() {
                        tr!("Close settings")
                    } else {
                        tr!("Close profile editor")
                    },
                    false,
                )
                .on_click(cx.listener(|this, _, window, cx| {
                    crate::web_panels::keyboard_to_app(window);
                    this.dismiss_bot_profile(true, cx);
                })),
            )
            .children(
                self.bots
                    .profile_panel
                    .group_settings()
                    .and_then(|_| self.render_original_group_folder(cx)),
            )
            .child(div().flex_1().min_h_0().children(body))
            .into_any_element()
    }
}

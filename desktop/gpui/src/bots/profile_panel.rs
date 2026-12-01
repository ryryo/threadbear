use super::*;

const PANEL: &str = "bot.original-profile";

#[derive(Default)]
pub(super) struct ProfilePanel {
    pub(super) available: bool,
    pub(super) management: bool,
    pub(super) creation_available: bool,
    pub(super) creation_start: bool,
    current: Option<View>,
    opening_created_bot: Option<CreationReceipt>,
}

struct CreationReceipt {
    bot: String,
    lease: String,
    operation: String,
}

#[derive(Deserialize)]
struct Lease {
    id: String,
    url: String,
}

struct View {
    id: String,
    bot_id: Option<String>,
    session: Option<u64>,
    management: bool,
    panel: ThreadSummary,
}

impl ProfilePanel {
    pub(super) fn active(&self) -> bool {
        self.current.is_some()
    }

    pub(super) fn creating(&self) -> bool {
        self.current
            .as_ref()
            .is_some_and(|view| view.bot_id.is_none())
    }
}

impl Lease {
    fn address(&self, language: &str, theme: &str, create: bool) -> Option<String> {
        let (url, fragment) = self.url.split_once('#')?;
        let path = if create { "/create" } else { "/" };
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
    pub(super) fn uses_profile_settings(&self, cx: &App) -> bool {
        self.bots.profile_panel.management
            && !self.bots.detail.as_ref().is_some_and(|detail| {
                detail
                    .bot
                    .privacy
                    .as_ref()
                    .is_some_and(|privacy| privacy.moving.is_some())
            })
            && crate::web_runtime::runtime(cx).is_some_and(|view| {
                view.read(cx).state == threadbear_core::web_runtime::State::Ready
            })
    }

    pub(super) fn open_original_profile(&mut self, cx: &mut Context<Self>) {
        let Some(detail) = &self.bots.detail else {
            return;
        };
        if self.bots.busy || !self.bots.profile_panel.available || detail.bot.archived_at.is_some()
        {
            return;
        }
        self.open_bot_panel(Some(detail.bot.id.clone()), None, cx);
    }

    pub(super) fn open_new_chat_creation(
        &mut self,
        name: String,
        brief: String,
        cx: &mut Context<Self>,
    ) {
        if !self.bots.busy && self.bots.profile_panel.creation_available {
            let start = self
                .bots
                .profile_panel
                .creation_start
                .then(|| json!({ "name": name, "brief": brief }));
            self.open_bot_panel(None, start, cx);
        }
    }

    fn open_bot_panel(
        &mut self,
        bot: Option<String>,
        start: Option<Value>,
        cx: &mut Context<Self>,
    ) {
        let session = self.client.connected_session();
        let create = bot.is_none();
        let management = !create && self.uses_profile_settings(cx);
        let new_chat = self.new_chat_creating();
        let selected = self.bots.selected.clone();
        let client = self.client.clone();
        self.bots.busy = true;
        self.bots.error = None;
        cx.notify();
        cx.spawn(async move |this, cx| {
            let params = if let Some(ref id) = bot {
                    if management { json!({ "botId": id, "management": true }) } else { json!({ "botId": id }) }
                }
                else if let Some(start) = start { json!({ "create": true, "start": start }) }
                else { json!({ "create": true }) };
            let result = call(client, "bots.profilePanel.open", params).await;
            this.update(cx, |this, cx| {
                this.bots.busy = false;
                if management && this.client.connected_session() != session {
                    return;
                }
                let value = match result {
                    Ok(value) => value,
                    Err(error) => {
                        if new_chat {
                            this.new_chat_creation_error(error.message);
                        } else {
                            this.bots.error = Some(error.message);
                        }
                        cx.notify();
                        return;
                    }
                };
                let Ok(lease) = serde_json::from_value::<Lease>(value) else {
                    this.bots.error = Some(tr!("Could not open the Bot profile.").into());
                    this.new_chat_creation_closed(false);
                    cx.notify();
                    return;
                };
                if (new_chat && this.new_chat_creating()) || (!new_chat && this.home_page() == Some(SidebarMode::Bots)
                    && this.bots.selected == selected && this.open_project().is_none()
                    && (create || this.bots.tab == Tab::Settings))
                {
                    let language = threadbear_core::i18n::active_locale().name();
                    let theme = if cx.theme().mode.is_dark() { "dark" } else { "light" };
                    if let Some(address) = lease.address(language, theme, create) {
                        // The existing patch URL panel renderer reads this local
                        // adapter. No thread actually owns this panel or its URL.
                        let panel = ThreadSummary {
                            panels: Some(vec![json!({ "id": PANEL, "title": if create { tr!("New Bot") } else { tr!("Profile") }, "kind": "url", "url": address })]),
                            ..Default::default()
                        };
                        this.bots.profile_panel.current = Some(View { id: lease.id, bot_id: bot, session, management, panel });
                        cx.notify();
                        return;
                    }
                    this.bots.error = Some(tr!("Could not open the Bot profile.").into());
                }
                this.new_chat_creation_closed(false);
                this.revoke_profile(lease.id, None, cx);
                cx.notify();
            }).ok();
        }).detach();
    }

    pub(crate) fn pick_profile_folder(&mut self, params: &Value, cx: &mut Context<Self>) {
        let Some(view) = self.bots.profile_panel.current.as_ref() else {
            return;
        };
        let Some((request, purpose)) = params["requestId"].as_str().zip(params["purpose"].as_str())
        else {
            return;
        };
        let Some(session) = view.session else {
            return;
        };
        if !view.management
            || self.client.connected_session() != Some(session)
            || self.home_page() != Some(SidebarMode::Bots)
            || self.bots.tab != Tab::Settings
            || self.bots.selected.as_deref() != view.bot_id.as_deref()
            || params["id"].as_str() != Some(view.id.as_str())
            || params["botId"].as_str() != view.bot_id.as_deref()
        {
            return;
        }
        let fixture = match purpose {
            "work" => "TB_BOT_SETTINGS_WORK_FOLDER",
            "private" => "TB_BOT_SETTINGS_PRIVATE_FOLDER",
            _ => return,
        };
        let (id, request) = (view.id.clone(), request.to_owned());
        if let Some(path) = cfg!(feature = "automation")
            .then(|| std::env::var(fixture).ok())
            .flatten()
        {
            self.send_profile_folder_choice(id, request, session, Some(path), cx);
            return;
        }
        let paths = cx.prompt_for_paths(PathPromptOptions {
            files: false,
            directories: true,
            multiple: false,
            prompt: Some(tr!("Choose").into()),
        });
        cx.spawn(async move |this, cx| {
            let folder = paths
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
                this.send_profile_folder_choice(id, request, session, folder, cx);
            })
            .ok();
        })
        .detach();
    }

    fn send_profile_folder_choice(
        &self,
        id: String,
        request: String,
        session: u64,
        folder: Option<String>,
        cx: &mut Context<Self>,
    ) {
        if self.client.connected_session() != Some(session)
            || self
                .bots
                .profile_panel
                .current
                .as_ref()
                .is_none_or(|view| view.id != id)
        {
            return;
        }
        let client = self.client.clone();
        cx.spawn(async move |_, _| {
            let _ = call(
                client,
                "bots.profilePanel.folderChoice",
                json!({ "id": id, "requestId": request, "folder": folder }),
            )
            .await;
        })
        .detach();
    }

    pub(crate) fn manage_profile_memory(&mut self, params: &Value, cx: &mut Context<Self>) {
        let Some(view) = self.bots.profile_panel.current.as_ref() else {
            return;
        };
        let Some(bot_id) = view.bot_id.as_ref() else {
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
        if (self.home_page() != Some(SidebarMode::Bots) && !self.new_chat_creating())
            || self.open_project().is_some()
            || !self
                .bots
                .profile_panel
                .current
                .as_ref()
                .is_some_and(|view| {
                    view.bot_id.is_none() && params["id"].as_str() == Some(view.id.as_str())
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
            self.new_chat_creation_closed(true);
            self.set_mode(SidebarMode::Bots, cx);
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

    fn revoke_profile(&self, id: String, acknowledged: Option<String>, cx: &mut Context<Self>) {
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
        let Some(view) = self.bots.profile_panel.current.take() else {
            return;
        };
        self.new_chat_creation_closed(false);
        self.revoke_profile(view.id, None, cx);
        if view.management && self.bots.tab == Tab::Settings {
            self.bots.tab = Tab::Conversations;
        }
        if refresh {
            if let Some(bot) = self.bots.selected.clone() {
                self.load_bot(bot, cx);
            }
            if view.management {
                self.refresh_bots_status(cx);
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
            crate::web_panels::section(self, &view.panel, PANEL, false, window, cx)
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
            .child(div().flex_1().min_h_0().children(body))
            .into_any_element()
    }
}

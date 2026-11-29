//! The first-model card from DS-Bot's ModelChoiceDock. The Composer owns it
//! so a model pick, and any refusal, stay with the conversation that asked.
use crate::a11y::A11yRole as _;
use crate::bots::marks::{picture, Pictures, RosterMark};
use crate::composer::Composer;
use crate::settings_window::Tab;
use crate::style::{self, px};
use gpui_kit::base::TestSupportExt as _;
use gpui_kit::component::button::Button;
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _, Disableable as _, Sizable as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::OnceLock;
use threadbear_core::logins::Account;
use threadbear_core::{tr, trf};

#[derive(Clone, PartialEq)]
struct ViewKey {
    target: Value,
    model: Option<String>,
    account_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum CardState {
    Unselected,
    Lost,
    LocalUnavailable,
    Pending,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CardBot {
    name: String,
    revision: u64,
    #[serde(default)]
    avatar: Value,
    roster_mark: Option<RosterMark>,
    #[serde(skip)]
    pictures: OnceLock<Pictures>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Model {
    #[serde(rename = "ref")]
    reference: String,
    provider: String,
    provider_name: String,
    name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Card {
    state: CardState,
    model: Option<String>,
    bot: CardBot,
    generation: String,
    epoch: u64,
    models: Vec<Model>,
    default_model: Option<String>,
    login_to_repair: Option<String>,
    pending_operation_id: Option<String>,
}

#[derive(Deserialize)]
struct Reply {
    card: Option<Card>,
}

#[derive(Default)]
pub(crate) struct InitialModelView {
    key: Option<ViewKey>,
    accounts: Vec<Account>,
    card: Option<Card>,
    loading: bool,
    choosing: bool,
    // Kept across a dropped reply, even when the refreshed catalog is gone.
    attempt: Option<Value>,
    error: Option<String>,
    fetch: u64,
    operation: u64,
}

impl Composer {
    pub(crate) fn render_initial_bot_model(
        &mut self,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let app = self.app.upgrade()?;
        let thread = app.read(cx).threads.get(self.thread_id.as_ref()?)?.clone();
        if !thread.bot_initial_conversation || thread.runner_id.is_some() || thread.moving.is_some()
        {
            return None;
        }
        let link = thread.bot_link.as_ref()?;
        let key = ViewKey {
            target: json!({ "botId": link.bot_id, "conversationId": link.conversation_id,
            "threadId": thread.id }),
            model: thread.model.clone(),
            account_id: thread.account_id.clone(),
        };
        let accounts = &app.read(cx).logins.accounts;
        if self.initial_bot_model.key.as_ref() != Some(&key)
            || &self.initial_bot_model.accounts != accounts
        {
            if self
                .initial_bot_model
                .key
                .as_ref()
                .is_some_and(|previous| previous.target != key.target)
            {
                self.initial_bot_model.card = None;
                self.initial_bot_model.error = None;
                self.initial_bot_model.attempt = None;
                self.initial_bot_model.choosing = false;
            }
            self.initial_bot_model.key = Some(key);
            self.initial_bot_model.accounts.clone_from(accounts);
            self.load_initial_bot_model(cx);
        }

        let view = &self.initial_bot_model;
        let mut row = v_flex().gap(px(8.)).px(px(12.)).py(px(9.));
        if let Some(card) = &view.card {
            let bot = &card.bot;
            let text = match card.state {
                CardState::Lost => trf!("{model} is not available anymore. Pick another model for me.", model = card.model.as_deref().unwrap_or_default()),
                CardState::LocalUnavailable => tr!("The local CLI for this Bot is unavailable.").to_owned(),
                CardState::Pending => tr!("Waiting for this Bot's model selection to finish.").to_owned(),
                CardState::Unselected if card.models.is_empty() => trf!("Hi, I'm {name}. I don't have a model yet. How do you want to set one up?", name = bot.name),
                CardState::Unselected => trf!("Hi, I'm {name}. Pick a model for me first. You can change it later in my details.", name = bot.name),
            };
            row = row.child(
                h_flex()
                    .items_start()
                    .gap(px(7.))
                    .children(picture(
                        &bot.pictures,
                        &bot.avatar,
                        bot.roster_mark.as_ref(),
                        cx.theme().mode.is_dark(),
                        22.,
                    ))
                    .child(
                        div()
                            .id("initial-bot-model-prompt")
                            .min_w_0()
                            .test_support()
                            .role(Role::Label)
                            .aria_label(text.clone())
                            .child(text),
                    ),
            );
            let busy = view.choosing || view.loading;
            if matches!(card.state, CardState::Unselected | CardState::Lost)
                && !card.models.is_empty()
            {
                row = row.child(Self::render_initial_bot_model_choices(card, busy, cx));
            }
            let mut actions = h_flex().flex_wrap().gap(px(5.));
            if let Some(id) = card.login_to_repair.clone() {
                let app = app.clone();
                actions = actions.child(
                    Button::new("repair-initial-bot-login")
                        .small()
                        .outline()
                        .label(tr!("Sign in"))
                        .tooltip(tr!("Sign in"))
                        .on_click(move |_, _, cx| {
                            app.update(cx, |app, cx| app.sign_in_login(&id, cx))
                        }),
                );
            }
            let tab = if matches!(card.state, CardState::LocalUnavailable) {
                Tab::Runners
            } else {
                Tab::Models
            };
            actions = actions.child(
                div()
                    .id("manage-initial-bot-models")
                    .test_support()
                    .a11y_role(Role::GenericContainer)
                    .aria_label(tr!("Manage models"))
                    .child(
                        Button::new("settings-models")
                            .small()
                            .outline()
                            .label(tr!("Manage models"))
                            .tooltip(tr!("Manage models"))
                            .on_click(move |_, _, cx| {
                                app.update(cx, |app, cx| app.open_settings(Some(tab), cx))
                            }),
                    ),
            );
            if let Some(operation) = card.pending_operation_id.as_ref().filter(|_| !busy) {
                let mut request = view.key.as_ref()?.target.clone();
                request["epoch"] = json!(card.epoch);
                request["operationId"] = json!(operation);
                actions = actions.child(
                    Button::new("retry-initial-bot-model")
                        .small()
                        .outline()
                        .label(tr!("Retry"))
                        .tooltip(tr!("Retry"))
                        .on_click(cx.listener(move |composer, _, _, cx| {
                            composer.submit_initial_bot_model(
                                "bots.conversations.resumeInitialModel",
                                request.clone(),
                                cx,
                            );
                        })),
                );
            }
            row = row.child(actions);
        } else if view.error.is_none() && !(view.loading && thread.model.is_none()) {
            return None;
        }
        if view.choosing || view.loading {
            row = row.child(if view.choosing {
                tr!("Saving…")
            } else {
                tr!("Loading models…")
            });
        }
        if let Some(error) = &view.error {
            row = row.child(
                div()
                    .id("initial-bot-model-error")
                    .test_support()
                    .role(Role::Alert)
                    .aria_label(error.clone())
                    .text_color(cx.theme().danger)
                    .child(error.clone()),
            );
            if view.card.is_none() {
                row = row.child(
                    Button::new("reload-initial-bot-models")
                        .small()
                        .outline()
                        .label(tr!("Retry"))
                        .tooltip(tr!("Retry"))
                        .on_click(
                            cx.listener(|composer, _, _, cx| composer.load_initial_bot_model(cx)),
                        ),
                );
            }
        }
        Some(row.into_any_element())
    }

    fn render_initial_bot_model_choices(
        card: &Card,
        busy: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let mut groups: Vec<(&str, &str, Vec<&Model>)> = Vec::new();
        for model in &card.models {
            if let Some(group) = groups.iter_mut().find(|group| group.0 == model.provider) {
                group.2.push(model);
            } else {
                groups.push((&model.provider, &model.provider_name, vec![model]));
            }
        }
        let mut choices = div()
            .id("initial-bot-models")
            .max_h(px(148.))
            .overflow_y_scroll();
        for (_, provider, models) in groups {
            let mut buttons = h_flex().flex_wrap().gap(px(5.));
            for model in models {
                let reference = model.reference.clone();
                let title = format!("{} · {provider}", model.name);
                let tip = if card.default_model.as_deref() == Some(reference.as_str()) {
                    format!("{title} · {}", tr!("Default"))
                } else {
                    title
                };
                let tip: SharedString = tip.into();
                buttons = buttons.child(
                    div()
                        .id(SharedString::from(reference.clone()))
                        .test_support()
                        .a11y_role(Role::GenericContainer)
                        .aria_label(tip.clone())
                        .child(
                            Button::new("select-initial-model")
                                .small()
                                .outline()
                                .label(model.name.clone())
                                .disabled(busy)
                                .tooltip(tip)
                                .on_click(cx.listener(move |composer, _, _, cx| {
                                    composer.choose_initial_bot_model(&reference, cx)
                                })),
                        ),
                );
            }
            choices = choices.child(
                v_flex()
                    .gap(px(3.))
                    .pb(px(6.))
                    .child(
                        div()
                            .text_color(style::secondary_text(cx))
                            .child(provider.to_owned()),
                    )
                    .child(buttons),
            );
        }
        choices.into_any_element()
    }

    fn load_initial_bot_model(&mut self, cx: &mut Context<Self>) {
        let view = &mut self.initial_bot_model;
        let Some(key) = view.key.clone() else {
            return;
        };
        view.loading = true;
        view.fetch += 1;
        let request = view.fetch;
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            let result = crate::call(
                client,
                "bots.conversations.initialModel",
                key.target.clone(),
            )
            .await;
            this.update(cx, |this, cx| {
                let view = &mut this.initial_bot_model;
                if view.fetch != request || view.key.as_ref() != Some(&key) {
                    return;
                }
                view.loading = false;
                match result {
                    Ok(value) => match serde_json::from_value::<Reply>(value) {
                        Ok(reply) => {
                            view.card = reply.card;
                            if view.card.is_none() {
                                view.attempt = None;
                                view.error = None;
                            }
                        }
                        Err(error) => view.error = Some(error.to_string()),
                    },
                    Err(error) => view.error = Some(error.message),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn choose_initial_bot_model(&mut self, reference: &str, cx: &mut Context<Self>) {
        let view = &self.initial_bot_model;
        let (Some(card), Some(key)) = (&view.card, &view.key) else {
            return;
        };
        if view.choosing || view.loading {
            return;
        }
        if let Some(attempt) = &view.attempt {
            if attempt["modelRef"] == reference
                && attempt["generation"] == card.generation
                && attempt["revision"] == card.bot.revision
                && attempt["epoch"] == card.epoch
            {
                return self.submit_initial_bot_model(
                    "bots.conversations.chooseInitialModel",
                    attempt.clone(),
                    cx,
                );
            }
        }
        let Some(mut request) = key.target.as_object().cloned() else {
            return;
        };
        let operation = view.operation + 1;
        request.extend([
            (
                "operationId".into(),
                json!(format!(
                    "initial-{}-{}-{}-{}",
                    std::process::id(),
                    crate::now_ms(),
                    self.thread_id.as_deref().unwrap_or_default(),
                    operation
                )),
            ),
            ("modelRef".into(), json!(reference)),
            ("generation".into(), json!(card.generation)),
            ("epoch".into(), json!(card.epoch)),
            ("revision".into(), json!(card.bot.revision)),
        ]);
        self.initial_bot_model.operation = operation;
        self.submit_initial_bot_model(
            "bots.conversations.chooseInitialModel",
            Value::Object(request),
            cx,
        );
    }

    fn submit_initial_bot_model(
        &mut self,
        method: &'static str,
        request: Value,
        cx: &mut Context<Self>,
    ) {
        let view = &mut self.initial_bot_model;
        if view.choosing {
            return;
        }
        view.attempt = Some(request.clone());
        view.choosing = true;
        view.error = None;
        let client = self.client.clone();
        cx.notify();
        cx.spawn(async move |this, cx| {
            let result = crate::call(client, method, request.clone()).await;
            this.update(cx, |this, cx| {
                let view = &mut this.initial_bot_model;
                if view.attempt.as_ref() != Some(&request) {
                    return;
                }
                view.choosing = false;
                match result {
                    Ok(_) => {
                        view.card = None;
                        view.attempt = None;
                    }
                    Err(error) => view.error = Some(error.message),
                }
                this.load_initial_bot_model(cx);
                cx.notify();
            })
            .ok();
        })
        .detach();
    }
}

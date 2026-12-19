// Settings > Models > Auto model routing: configures Gemini Decision 2 routing
// for threads using the reserved model id "auto" (Claude, Codex, Gemini).
use super::*;
use crate::push_button::PushButton;
use threadbear_core::runner_settings::AutoModelSettings;

#[derive(Default)]
pub(crate) struct AutoModelDraft {
    key_input: Option<Entity<InputState>>,
    saving_key: bool,
    testing_key: bool,
    /// `(ok, message)` from the last Save, Remove or Test action.
    status: Option<(bool, String)>,
}

fn key_status_text(cfg: &AutoModelSettings) -> String {
    if !cfg.has_key {
        return "Not set".to_owned();
    }
    let hint = cfg.key_hint.as_deref().unwrap_or("");
    match (cfg.key_source.as_deref(), hint.is_empty()) {
        (Some("env"), false) => format!("From GEMINI_API_KEY ({hint})"),
        (Some("env"), true) => "From GEMINI_API_KEY".to_owned(),
        (_, false) => format!("Saved ({hint})"),
        (_, true) => "Saved".to_owned(),
    }
}

fn api_tier_label(tier: &str) -> &'static str {
    match tier {
        "paid" => "Paid / Credits",
        _ => "Free tier (AI Studio)",
    }
}

fn mode_label(mode: &str) -> &'static str {
    match mode {
        "first_turn_only" => "First turn only",
        _ => "Every turn",
    }
}

fn preset_label(preset: &str) -> &'static str {
    match preset {
        "save_quota" => "Save quota",
        "quality_first" => "Quality first",
        _ => "Balanced",
    }
}

impl SettingsWindow {
    fn ensure_gemini_key_input(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Entity<InputState> {
        if let Some(input) = &self.auto_model.key_input {
            return input.clone();
        }
        let input = cx.new(|cx| {
            let mut state = InputState::new(window, cx).placeholder("AIza…");
            state.set_masked(true, window, cx);
            state
        });
        let sub = cx.subscribe_in(
            &input,
            window,
            |this, _, ev: &InputEvent, window, cx| match ev {
                InputEvent::PressEnter { .. } => this.save_typed_gemini_key(window, cx),
                InputEvent::Change => cx.notify(),
                _ => {}
            },
        );
        self._subs.push(sub);
        self.auto_model.key_input = Some(input.clone());
        input
    }

    fn save_typed_gemini_key(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(input) = self.auto_model.key_input.clone() else {
            return;
        };
        let key = input.read(cx).value().trim().to_owned();
        if key.is_empty() {
            self.auto_model.status = Some((false, "Paste a Gemini API key first".to_owned()));
            cx.notify();
            return;
        }
        self.send_gemini_key(Some(key), window, cx);
    }

    fn send_gemini_key(
        &mut self,
        key: Option<String>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.auto_model.saving_key {
            return;
        }
        let Some(client) = self.client(cx) else {
            return;
        };
        let removed = key.is_none();
        self.auto_model.saving_key = true;
        self.auto_model.status = None;
        cx.notify();
        let params = match key {
            Some(k) => json!({ "key": k }),
            None => json!({ "key": Value::Null }),
        };
        let going = crate::call_action(client, "settings.setGeminiKey", params);
        cx.spawn_in(window, async move |this, cx| {
            let res = going.await;
            this.update_in(cx, |this, window, cx| {
                this.auto_model.saving_key = false;
                match res {
                    Ok(v) => {
                        if let Some(app) = this.app.upgrade() {
                            app.update(cx, |app, cx| {
                                app.runner_settings_state.on_updated(v["settings"].clone());
                                cx.notify();
                            });
                        }
                        if let Some(input) = this.auto_model.key_input.clone() {
                            input.update(cx, |s, cx| s.set_value(String::new(), window, cx));
                        }
                        this.auto_model.status = Some((
                            true,
                            if removed {
                                "Key removed".to_owned()
                            } else {
                                "Key saved".to_owned()
                            },
                        ));
                    }
                    Err(e) => {
                        this.auto_model.status = Some((false, e.message));
                    }
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn test_gemini_key(&mut self, cx: &mut Context<Self>) {
        if self.auto_model.testing_key {
            return;
        }
        let Some(client) = self.client(cx) else {
            return;
        };
        let typed = self
            .auto_model
            .key_input
            .as_ref()
            .map(|input| input.read(cx).value().trim().to_owned())
            .filter(|s| !s.is_empty());
        let params = match typed {
            Some(k) => json!({ "key": k }),
            None => json!({}),
        };
        self.auto_model.testing_key = true;
        self.auto_model.status = None;
        cx.notify();
        let going = crate::call_action(client, "settings.testGeminiKey", params);
        cx.spawn(async move |this, cx| {
            let res = going.await;
            this.update(cx, |this, cx| {
                this.auto_model.testing_key = false;
                match res {
                    Ok(v) => {
                        let ok = v["ok"].as_bool().unwrap_or(false);
                        let ms = v["ms"].as_u64().unwrap_or(0);
                        let message = v["message"].as_str().map(str::to_owned);
                        if ok {
                            this.auto_model.status = Some((true, format!("Connected ({ms}ms)")));
                        } else {
                            this.auto_model.status = Some((
                                false,
                                message.unwrap_or_else(|| "Gemini API test failed".to_owned()),
                            ));
                        }
                    }
                    Err(e) => {
                        this.auto_model.status = Some((false, e.message));
                    }
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    pub(super) fn auto_model_section(
        &mut self,
        settings: &RunnerSettings,
        crumb: Option<SearchCrumb>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let cfg = settings.auto_model.as_ref()?;
        let input = self.ensure_gemini_key_input(window, cx);
        let typed_non_empty = !input.read(cx).value().trim().is_empty();
        let can_test = typed_non_empty || cfg.has_key;
        let has_file_key = cfg.has_key && cfg.key_source.as_deref() == Some("file");

        let me_save = cx.entity().downgrade();
        let save_btn = PushButton::new(
            "settings-auto-model-save-key",
            "Save",
            "Save the Gemini API key on this runner (mode 0600)",
        )
        .small()
        .busy(self.auto_model.saving_key)
        .disabled(!typed_non_empty && !self.auto_model.saving_key)
        .render(cx, move |_, window, cx| {
            me_save
                .update(cx, |this, cx| this.save_typed_gemini_key(window, cx))
                .ok();
        });

        let me_test = cx.entity().downgrade();
        let test_btn = PushButton::new(
            "settings-auto-model-test-key",
            "Test",
            "Send a one-question check to Gemini Decision 2",
        )
        .small()
        .busy(self.auto_model.testing_key)
        .disabled(!can_test && !self.auto_model.testing_key)
        .render(cx, move |_, _, cx| {
            me_test.update(cx, |this, cx| this.test_gemini_key(cx)).ok();
        });

        let mut key_controls = h_flex()
            .gap(px(6.))
            .items_center()
            .child(
                crate::highlights::tipped(
                    div().id("settings-auto-model-key-holder").w(px(170.)),
                    "Gemini API key from Google AI Studio, stored in secrets/gemini-api-key",
                )
                .child(Input::new(&input).small()),
            )
            .child(save_btn)
            .child(test_btn);

        if has_file_key {
            let me_remove = cx.entity().downgrade();
            let remove_btn = PushButton::new(
                "settings-auto-model-remove-key",
                "Remove",
                "Delete the saved Gemini API key file from this runner",
            )
            .small()
            .disabled(self.auto_model.saving_key)
            .render(cx, move |_, window, cx| {
                me_remove
                    .update(cx, |this, cx| this.send_gemini_key(None, window, cx))
                    .ok();
            });
            key_controls = key_controls.child(remove_btn);
        }

        let key_status = key_status_text(cfg);
        let status_color = if cfg.has_key {
            style::secondary_text(cx)
        } else {
            style::faint_text(cx)
        };
        let key_col = v_flex()
            .gap(px(4.))
            .items_end()
            .child(key_controls)
            .child(
                div()
                    .text_size(px(11.5))
                    .text_color(status_color)
                    .child(key_status),
            )
            .when_some(self.auto_model.status.clone(), |el, (ok, msg)| {
                let color = if ok {
                    style::secondary_text(cx)
                } else {
                    cx.theme().danger
                };
                el.child(div().text_size(px(11.5)).text_color(color).child(msg))
            });

        let api_tier_menu = self.menu(
            "settings-auto-model-api-tier",
            api_tier_label(&cfg.api_tier).to_owned(),
            None,
            "Choose whether Gemini Decision 2 uses AI Studio's free tier or a paid/credits key",
            vec![
                (
                    "Free tier (AI Studio)".to_owned(),
                    cfg.api_tier != "paid",
                    json!({ "autoModel": { "apiTier": "free" } }),
                ),
                (
                    "Paid / Credits".to_owned(),
                    cfg.api_tier == "paid",
                    json!({ "autoModel": { "apiTier": "paid" } }),
                ),
            ],
            cx,
        );

        let mode_menu = self.menu(
            "settings-auto-model-mode",
            mode_label(&cfg.mode).to_owned(),
            None,
            "Choose whether Auto routes every turn or only the first turn of a thread",
            vec![
                (
                    "Every turn".to_owned(),
                    cfg.mode != "first_turn_only",
                    json!({ "autoModel": { "mode": "per_turn" } }),
                ),
                (
                    "First turn only".to_owned(),
                    cfg.mode == "first_turn_only",
                    json!({ "autoModel": { "mode": "first_turn_only" } }),
                ),
            ],
            cx,
        );

        let preset_menu = self.menu(
            "settings-auto-model-preset",
            preset_label(&cfg.preset).to_owned(),
            None,
            "Bias Auto model routing toward saving quota or picking higher tiers sooner",
            vec![
                (
                    "Balanced".to_owned(),
                    cfg.preset != "save_quota" && cfg.preset != "quality_first",
                    json!({ "autoModel": { "preset": "balanced" } }),
                ),
                (
                    "Save quota".to_owned(),
                    cfg.preset == "save_quota",
                    json!({ "autoModel": { "preset": "save_quota" } }),
                ),
                (
                    "Quality first".to_owned(),
                    cfg.preset == "quality_first",
                    json!({ "autoModel": { "preset": "quality_first" } }),
                ),
            ],
            cx,
        );

        let mut rows = vec![
            row("Gemini API key", key_col.into_any_element(), cx),
            row("API tier", api_tier_menu, cx),
            row("Routing mode", mode_menu, cx),
            row("Quota preset", preset_menu, cx),
        ];

        if cfg.api_tier != "paid" {
            rows.push(
                div()
                    .px(px(ROW_INSET))
                    .py(px(8.))
                    .text_size(px(12.))
                    .line_height(px(16.5))
                    .text_color(style::secondary_text(cx))
                    .child("AI Studio free tier limits input to 4,000 characters, omits images, and Google may use inputs to improve models. Add confidential directories to Private folders below so Auto never sends them.")
                    .into_any_element(),
            );
        }

        Some(section_in(
            "settings-auto-model-section",
            "Auto model routing",
            "Pick Auto in any Claude, Codex or Gemini thread and Gemini Decision 2 selects the model and effort level for each turn without restarting the session. Threads in Private folders never call Gemini.",
            "change Auto model routing or per-provider tier overrides in runner.json.",
            crumb,
            rows,
            cx,
        ))
    }
}

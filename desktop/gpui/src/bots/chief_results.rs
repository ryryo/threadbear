//! Quiet, centered creation lines from DS-Bot's cells.js and styles.js.
//! The Runner supplies only the committed result, and the live roster owns navigation.
use super::*;
use threadbear_core::reducer::{BotCreationKind, BotCreationResult};

impl Threadbear {
    pub(crate) fn note_chief_creation(&mut self, thread: &str, cx: &mut Context<Self>) {
        if self.mode == SidebarMode::Bots
            && self
                .threads
                .get(thread)
                .and_then(|thread| workspace::personal_bot(thread))
                .is_some()
        {
            self.refresh_bot_list(cx, false);
            if self.bots.groups.available {
                self.load_group_roster(cx);
            }
        }
    }

    fn chief_result_target<'a>(
        &'a self,
        source: &str,
        result: &BotCreationResult,
    ) -> Option<(&'a str, Vec<&'a Profile>)> {
        let session = self.client.connected_session()?;
        if !self.compact_bot_conversation(source) || self.bots.list_session != Some(session) {
            return None;
        }
        let bot = |id: &str| {
            self.bots.list.iter().find(|bot| {
                bot.id == id
                    && bot.archived_at.is_none()
                    && bot.privacy.is_none()
                    && self.workspace_team_contains(id)
            })
        };
        bot(workspace::personal_bot(self.open_thread()?)?)?;
        match result.kind {
            BotCreationKind::Bot => {
                let bot =
                    bot(&result.target_id).filter(|bot| bot.revision >= result.target_revision)?;
                Some((&bot.name, vec![bot]))
            }
            BotCreationKind::Group => {
                let group = self.workspace_groups().find(|group| {
                    group.id == result.target_id && group.revision >= result.target_revision
                })?;
                Some((
                    &group.title,
                    group.member_ids.iter().filter_map(|id| bot(id)).collect(),
                ))
            }
        }
    }

    pub(crate) fn chief_creation_row(
        &self,
        source: &str,
        result: &BotCreationResult,
        app: WeakEntity<Self>,
        cx: &App,
    ) -> Option<AnyElement> {
        if !self.compact_bot_conversation(source) {
            return None;
        }
        let label = match result.kind {
            BotCreationKind::Bot => tr!("Created"),
            BotCreationKind::Group => tr!("Created group"),
        };
        let muted = style::secondary_text(cx);
        let row = h_flex()
            .w_full()
            .min_h(px(24.))
            .justify_center()
            .gap(px(4.))
            .my(px(2.))
            .text_size(px(12.))
            .text_color(muted)
            .child(label);
        let Some((name, profiles)) = self.chief_result_target(source, result) else {
            return Some(row.child(tr!("Unavailable")).into_any_element());
        };
        let label = name.to_owned();
        let dark = cx.theme().mode.is_dark();
        let pictures: Vec<_> = profiles
            .iter()
            .take(3)
            .filter_map(|bot| {
                marks::picture(
                    &bot.pictures,
                    &bot.avatar,
                    bot.roster_mark.as_ref(),
                    dark,
                    16.,
                )
            })
            .collect();
        let count = pictures.len();
        let stack = div()
            .relative()
            .flex_none()
            .h(px(16.))
            .w(px(16. + 11. * count.saturating_sub(1) as f32))
            .children(pictures.into_iter().enumerate().map(|(i, mark)| {
                div()
                    .absolute()
                    .top_0()
                    .left(px(11. * i as f32))
                    .child(mark)
            }));
        let source = source.to_owned();
        let result = result.clone();
        let target = Button::new(SharedString::from(format!(
            "chief-created-{}",
            result.receipt_id
        )))
        .ghost()
        .small()
        .disabled(self.bots.busy || self.bots.editor.is_some() || self.group_edit_in_progress())
        .min_h(px(24.))
        .min_w_0()
        .max_w(px(260.))
        .tooltip(label.clone())
        .accessibility_label(label.clone())
        .child(
            h_flex()
                .min_w_0()
                .gap(px(4.))
                .when(count != 0, |row| row.child(stack))
                .when(profiles.len() > 3, |row| {
                    row.child(format!("+{}", profiles.len() - 3))
                })
                .child(
                    div()
                        .min_w_0()
                        .text_ellipsis()
                        .text_size(px(12.))
                        .text_color(muted)
                        .child(label),
                ),
        )
        .on_click(move |_, window, cx| {
            if let Some(app) = app.upgrade() {
                app.update(cx, |this, cx| {
                    if this.chief_result_target(&source, &result).is_none() {
                        return;
                    }
                    match result.kind {
                        BotCreationKind::Bot => {
                            this.open_workspace_bot(result.target_id.clone(), window, cx)
                        }
                        BotCreationKind::Group => {
                            this.open_group_from_thread(result.target_id.clone(), window, cx)
                        }
                    }
                });
            }
        });
        Some(row.child(target).into_any_element())
    }
}

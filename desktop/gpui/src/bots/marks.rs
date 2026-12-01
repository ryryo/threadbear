use super::*;
use std::sync::Arc;
use threadbear_core::trn;

#[derive(Clone, Deserialize)]
pub(crate) struct RosterMark {
    light: String,
    dark: Option<String>,
}

#[derive(Clone, Default)]
pub(crate) struct Pictures {
    photo: Option<Arc<Image>>,
    light: Option<Arc<Image>>,
    dark: Option<Arc<Image>>,
}

fn raster(data_url: &str) -> Option<Arc<Image>> {
    if data_url.len() > 160_000 {
        return None;
    }
    let (kind, data) = data_url.split_once(',')?;
    let format = match kind {
        "data:image/png;base64" => ImageFormat::Png,
        "data:image/jpeg;base64" => ImageFormat::Jpeg,
        "data:image/webp;base64" => ImageFormat::Webp,
        "data:image/gif;base64" => ImageFormat::Gif,
        _ => return None,
    };
    let bytes = threadbear_core::folders::base64_decode(data)?;
    Some(Arc::new(Image::from_bytes(format, bytes)))
}

fn svg(mark: &str) -> Option<Arc<Image>> {
    (mark.len() <= 32 * 1024 && mark.starts_with("<svg ")).then(|| {
        Arc::new(Image::from_bytes(
            ImageFormat::Svg,
            mark.as_bytes().to_vec(),
        ))
    })
}

fn character(mark: Arc<Image>, size: f32) -> AnyElement {
    img(crate::fit_picture::file_bytes_source(mark))
        .size(px(size))
        .object_fit(ObjectFit::Contain)
        .into_any_element()
}

pub(super) fn roster_picture(bot: &Profile, dark: bool) -> Option<AnyElement> {
    picture(
        &bot.pictures,
        &bot.avatar,
        bot.roster_mark.as_ref(),
        dark,
        18.,
    )
}

fn matches_active_task(
    thread: &ThreadSummary,
    source: Option<&ThreadSummary>,
    target: &RosterTarget,
) -> bool {
    let active = thread.bot_task_active.unwrap_or_else(|| thread.busy());
    if !active || thread.is_remote() || thread.is_archived() || thread.moving.is_some() {
        return false;
    }
    let Some(link) = thread
        .bot_link
        .as_ref()
        .filter(|link| link.task_id.is_some())
    else {
        return false;
    };
    let Some(origin) = source
        .filter(|source| !source.is_remote())
        .and_then(|source| source.bot_link.as_ref())
        .filter(|origin| origin.bot_id == link.bot_id && origin.task_id.is_none())
    else {
        return false;
    };
    // Group task threads are owned by the member Bot, while their source
    // conversation carries the Group association.
    match target {
        RosterTarget::Bot(id) => origin.group_id.is_none() && link.bot_id == *id,
        RosterTarget::Group(id) => origin.group_id.as_ref() == Some(id),
    }
}

impl Threadbear {
    pub(super) fn workspace_roster_badge(
        &self,
        target: &RosterTarget,
        pinned: bool,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let mut activity = 0;
        let mut active_tasks = 0;
        for thread in self.threads.values() {
            if self.bots.tasks_available
                && thread
                    .bot_link
                    .as_ref()
                    .is_some_and(|link| link.task_id.is_some())
            {
                let source = tasks::task_origin(thread)
                    .and_then(|id| self.threads.get(id))
                    .map(Arc::as_ref);
                active_tasks += usize::from(matches_active_task(thread, source, target));
            }
            let matches = match target {
                RosterTarget::Bot(id) => workspace::personal_bot(thread) == Some(id.as_str()),
                RosterTarget::Group(id) => {
                    thread
                        .bot_link
                        .as_ref()
                        .and_then(|link| link.group_id.as_deref())
                        == Some(id.as_str())
                        && !thread.is_remote()
                        && !thread.is_archived()
                }
            };
            if !matches {
                continue;
            }
            activity = activity.max(if thread.on_card() {
                3
            } else if thread.busy() {
                2
            } else if thread.unread() {
                1
            } else {
                0
            });
        }
        let state = match activity {
            3 => Some((tr!("Approval needed"), style::status_warning(cx))),
            2 => Some((tr!("Working"), style::secondary_text(cx))),
            1 => Some((tr!("Unread"), style::secondary_text(cx))),
            _ => None,
        };
        (pinned || state.is_some() || active_tasks > 0).then(|| {
            h_flex()
                .flex_none()
                .gap(px(4.))
                .children(pinned.then(|| {
                    crate::icons::symbol("pin")
                        .with_size(px(11.))
                        .text_color(style::secondary_text(cx))
                }))
                .children(
                    state.map(|(label, color)| {
                        div().text_size(px(10.)).text_color(color).child(label)
                    }),
                )
                .children((active_tasks > 0).then(|| {
                    let label = trn!(
                        "1 active background task",
                        "{count} active background tasks",
                        active_tasks
                    );
                    h_flex()
                        .id("roster-active-task-count")
                        .test_support()
                        .a11y_role(gpui_kit::Role::GenericContainer)
                        .aria_label(label.clone())
                        .tip(label)
                        .gap(px(2.))
                        .text_size(px(10.))
                        .text_color(style::secondary_text(cx))
                        .child(crate::icons::symbol("checklist").with_size(px(11.)))
                        .child(active_tasks.to_string())
                }))
                .into_any_element()
        })
    }
}

pub(crate) fn picture(
    cache: &std::sync::OnceLock<Pictures>,
    avatar: &Value,
    mark: Option<&RosterMark>,
    dark: bool,
    size: f32,
) -> Option<AnyElement> {
    let pictures = cache.get_or_init(|| Pictures {
        photo: avatar.get("image").and_then(Value::as_str).and_then(raster),
        light: mark.and_then(|mark| svg(&mark.light)),
        dark: mark.and_then(|mark| mark.dark.as_deref()).and_then(svg),
    });
    let mark = if dark {
        pictures.dark.as_ref().or(pictures.light.as_ref())
    } else {
        pictures.light.as_ref()
    }
    .cloned();
    if let Some(photo) = &pictures.photo {
        return Some(
            img(crate::fit_picture::bytes_source(photo.clone()))
                .size(px(size))
                .rounded_full()
                .object_fit(ObjectFit::Cover)
                .with_fallback(move || {
                    mark.clone()
                        .map(|mark| character(mark, size))
                        .unwrap_or_else(|| div().into_any_element())
                })
                .into_any_element(),
        );
    }
    mark.map(|mark| character(mark, size))
}

#[cfg(test)]
mod tests {
    use super::{matches_active_task, RosterTarget};
    use threadbear_core::inbox::{BotLink, ThreadSummary};

    #[test]
    fn counts_active_tasks_at_their_bot_or_group_origin() {
        let bot = RosterTarget::Bot("writer".into());
        let group = RosterTarget::Group("editorial".into());
        let other_group = RosterTarget::Group("other".into());
        let mut source = ThreadSummary {
            bot_link: Some(BotLink {
                bot_id: "writer".into(),
                conversation_id: "chat".into(),
                task_id: None,
                group_id: None,
            }),
            ..Default::default()
        };
        let mut task = ThreadSummary {
            status: "waiting".into(),
            bot_link: Some(BotLink {
                bot_id: "writer".into(),
                conversation_id: "check".into(),
                task_id: Some("check".into()),
                group_id: None,
            }),
            ..Default::default()
        };
        assert!(matches_active_task(&task, Some(&source), &bot));
        assert!(!matches_active_task(&task, Some(&source), &group));
        assert!(!matches_active_task(&task, None, &bot));
        source.bot_link.as_mut().unwrap().group_id = Some("editorial".into());
        assert!(matches_active_task(&task, Some(&source), &group));
        assert!(!matches_active_task(&task, Some(&source), &other_group));
        assert!(!matches_active_task(&task, Some(&source), &bot));
        task.status = "idle".into();
        task.bot_task_active = Some(true);
        assert!(matches_active_task(&task, Some(&source), &group));
        task.bot_task_active = Some(false);
        assert!(!matches_active_task(&task, Some(&source), &group));
    }
}

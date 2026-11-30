use super::*;
use std::sync::Arc;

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

impl Threadbear {
    pub(super) fn workspace_roster_badge(
        &self,
        target: &RosterTarget,
        pinned: bool,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let mut activity = 0;
        for thread in self.threads.values() {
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
            if activity == 3 {
                break;
            }
        }
        let state = match activity {
            3 => Some((tr!("Approval needed"), style::status_warning(cx))),
            2 => Some((tr!("Working"), style::secondary_text(cx))),
            1 => Some((tr!("Unread"), style::secondary_text(cx))),
            _ => None,
        };
        (pinned || state.is_some()).then(|| {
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

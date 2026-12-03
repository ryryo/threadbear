// The side pane's place in each thread, remembered across launches: the
// section it was showing (Highlights, Files, a panel) and the file or folder
// open over it. Without it a restart (the app updating itself several times a
// day) put every thread's pane back on the plain list, and Mike opened the
// same draft again after each one (13 Nov). A small file in the data folder,
// as the folded headings are (highlights_store.rs). A web page open in the
// pane isn't kept: it goes to the browser on opening (files.rs `begin_preview`).
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use threadbear_client::config::RunnerConfig;

/// Threads kept, the most lately changed: an archived thread's place goes in time
/// rather than the file growing for ever.
const KEEP: usize = 300;

/// One thread's pane, as it was left.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct Place {
    pub section: Option<String>,
    /// Legacy single preview (still read on upgrade from older versions).
    pub open: Option<Open>,
    /// Open per-thread file/folder panels, in tab order.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub panels: Vec<Open>,
    /// Which of `panels` was selected (by panel id), if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected: Option<String>,
    /// The right dock group's tabs, including sections and PRs.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub home: Option<HomeTabs>,
    /// When it last changed, in seconds since 1970, to know which to keep.
    pub at: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HomeTabs {
    pub panels: Vec<String>,
    pub selected: String,
    /// An explicit open also shows Highlights in a compact Bot workspace.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub reveal_highlights: bool,
}

impl Default for HomeTabs {
    fn default() -> Self {
        let selected = crate::shell::HIGHLIGHTS.to_owned();
        Self {
            panels: vec![selected.clone()],
            selected,
            reveal_highlights: false,
        }
    }
}

impl Place {
    pub(crate) fn previews(&self) -> &[Open] {
        if self.panels.is_empty() {
            self.open.as_slice()
        } else {
            &self.panels
        }
    }

    pub(crate) fn home_tabs(&self) -> HomeTabs {
        if let Some(home) = &self.home {
            return home.clone();
        }
        // Before home tabs were saved, there was a chosen section and an
        // optional preview selected above it.
        let mut home = HomeTabs::default();
        if let Some(section) = &self.section {
            if !home.panels.contains(section) {
                home.panels.push(section.clone());
            }
            home.selected.clone_from(section);
        }
        let previews = self.previews();
        home.panels.extend(previews.iter().map(Open::panel_id));
        if let Some(selected) = &self.selected {
            home.selected.clone_from(selected);
        } else if self
            .section
            .as_deref()
            .is_none_or(|s| s == crate::shell::HIGHLIGHTS)
        {
            if let Some(preview) = previews.last() {
                home.selected = preview.panel_id();
            }
        }
        home
    }

    pub(crate) fn select_section(&mut self, id: &str) {
        let mut tabs = self.home_tabs();
        if !tabs.panels.iter().any(|p| p == id) {
            tabs.panels.push(id.to_owned());
        }
        tabs.selected = id.to_owned();
        self.home = Some(tabs);
    }
}

/// The file or folder open over the section.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct Open {
    pub path: String,
    pub folder: bool,
    pub title: String,
    /// The section it was opened from, which Back goes to.
    pub from: String,
    /// The folders and files Mike came through to it in the browser, which
    /// Back goes through first, last one nearest.
    pub back: Vec<Open>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lines: Option<(usize, usize)>,
    /// Live mode belongs to the running app. On relaunch the file opens normally.
    #[serde(skip)]
    pub live: bool,
}

impl Open {
    pub(crate) fn panel_id(&self) -> String {
        use threadbear_core::highlights::{file_panel, folder_panel};
        if self.folder {
            let root = self.back.first().filter(|p| p.folder).unwrap_or(self);
            folder_panel(&root.path)
        } else {
            file_panel(&self.path)
        }
    }
}

fn path() -> PathBuf {
    RunnerConfig::from_env().home.join("desktop-pane.json")
}

pub(crate) fn load() -> HashMap<String, Place> {
    load_from(&path())
}

pub(crate) fn save(places: &HashMap<String, Place>) {
    save_to(&path(), places)
}

fn load_from(path: &Path) -> HashMap<String, Place> {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

fn save_to(path: &Path, places: &HashMap<String, Place>) {
    let mut newest: Vec<(&String, &Place)> = places.iter().collect();
    newest.sort_by(|a, b| b.1.at.cmp(&a.1.at).then_with(|| a.0.cmp(b.0)));
    let kept: HashMap<&String, &Place> = newest.into_iter().take(KEEP).collect();
    if let Ok(text) = serde_json::to_string(&kept) {
        // Best effort: it's where the pane was, not data. Written whole, and
        // only this user's, as everything in the data folder is: the paths
        // say what they've been reading.
        let _ = threadbear_core::private_file::write(path, text.as_bytes());
    }
}

pub(crate) fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn place(at: u64, path: &str) -> Place {
        Place {
            section: Some("threadbear.highlights".into()),
            open: Some(Open {
                path: path.into(),
                folder: false,
                title: "post.md".into(),
                from: "threadbear.highlights".into(),
                ..Default::default()
            }),
            at,
            ..Default::default()
        }
    }

    #[test]
    fn a_place_comes_back_as_it_was_left() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("desktop-pane.json");
        let mut deep = place(7, "/blog/drafts/post.md");
        let folder = Open {
            path: "/blog/drafts".into(),
            folder: true,
            title: "drafts".into(),
            from: "threadbear.files".into(),
            ..Default::default()
        };
        deep.open.as_mut().unwrap().back = vec![folder];
        let places = HashMap::from([
            ("t1".to_owned(), place(5, "/blog/post.md")),
            ("t3".to_owned(), deep),
            (
                "t2".to_owned(),
                Place {
                    section: Some("threadbear.files".into()),
                    open: None,
                    at: 6,
                    ..Default::default()
                },
            ),
        ]);
        save_to(&file, &places);
        assert_eq!(load_from(&file), places);
    }

    #[test]
    fn home_tabs_round_trip_with_prs_and_preview_order() {
        use crate::shell::FILES;
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("desktop-pane.json");
        let mut a = place(6, "/docs/post.md");
        a.open.as_mut().unwrap().lines = Some((3, 7));
        let preview = a.open.as_ref().unwrap().panel_id();
        let pr = threadbear_core::pull_requests::PrRef::parse("https://github.com/acme/app/pull/1")
            .unwrap()
            .panel_id();
        a.home = Some(HomeTabs {
            panels: vec![FILES.into(), preview, pr.clone()],
            selected: pr,
            reveal_highlights: true,
        });
        let b: Place = serde_json::from_str(r#"{"section":"threadbear.files","at":5}"#).unwrap();
        assert_eq!(b.home_tabs().selected, FILES);
        let places = HashMap::from([("a".into(), a), ("b".into(), b)]);
        save_to(&file, &places);
        assert_eq!(load_from(&file), places);
    }

    #[test]
    fn a_legacy_preview_without_tab_data_remains_selected() {
        let legacy = place(1, "/docs/post.md");
        let id = legacy.open.as_ref().unwrap().panel_id();
        let home = legacy.home_tabs();
        assert_eq!(home.panels, vec![crate::shell::HIGHLIGHTS, id.as_str()]);
        assert_eq!(home.selected, id);
    }

    #[test]
    fn only_the_latest_threads_are_kept() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("desktop-pane.json");
        let places: HashMap<String, Place> = (0..KEEP as u64 + 10)
            .map(|i| (format!("t{i}"), place(i, "/a.md")))
            .collect();
        save_to(&file, &places);
        let back = load_from(&file);
        assert_eq!(back.len(), KEEP);
        assert!(!back.contains_key("t0") && back.contains_key(&format!("t{}", KEEP + 9)));
    }

    #[test]
    fn a_missing_or_broken_file_reads_as_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("desktop-pane.json");
        assert!(load_from(&file).is_empty());
        std::fs::write(&file, "not json").unwrap();
        assert!(load_from(&file).is_empty());
    }
}

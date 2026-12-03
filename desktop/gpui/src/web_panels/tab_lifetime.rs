//! Browser tab lifetime: what survives a normal restart and when an idle tab
//! may be let go.
//!
//! Two things live here, both owned by the existing `BrowserTabs` registry and
//! the Browser pane's state (this module only supplies the rules):
//!
//! - `ThreadTabs` is the small durable record for thread-owned Browser tabs:
//!   order, the selected tab, pin, a safe URL and an optional narrow profile
//!   identifier. It never holds a tab id, element reference, controller,
//!   prompt, draft, renderer handle or page state. Restoring creates fresh
//!   registry ids through the existing `BrowserTabs::add`.
//! - `TabLifetime` is the bounded, lease-aware idle policy. Visibility, input,
//!   capture and page annotation hold leases; a tab with any of them, or a
//!   pinned tab, cannot be reclaimed. A sweep is scoped to one worktree, so an
//!   idle tab in another worktree is never a candidate.
//!
//! The durable file goes through `threadbear_core::private_file::write`, as
//! the pane store does: written whole, owner-only, and renamed into place. A
//! missing, corrupt, oversized or wrong-version file reads as nothing.
//!
//! W07 named profiles may set `SavedTab::profile` only when the storage for
//! that profile is explicitly owned by this app. It is a narrow identifier
//! (`[A-Za-z0-9._-]`, at most 64 bytes), never a path, key or credentials. The
//! restore call takes a profile-availability predicate and drops tabs whose
//! profile this launch cannot open.

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use threadbear_client::config::RunnerConfig;

/// The durable file's shape. A different version is not guessed at.
const FORMAT_VERSION: u32 = 1;
/// The whole file's ceiling, before parsing.
const MAX_BYTES: u64 = 256 * 1024;
/// Threads kept, newest first, so one runaway file cannot grow without bound.
const MAX_THREADS: usize = 60;
/// Tabs kept per thread. The registry's own live capacity is the hard bound.
const MAX_TABS_PER_THREAD: usize = super::BROWSER_CAPACITY;
/// A URL kept in the file, after userinfo, query and fragment are removed.
const MAX_URL: usize = 2_048;
/// A thread id or profile id in the file.
const MAX_ID: usize = 128;
const MAX_PROFILE: usize = 64;
/// Orca's Memory Saver default: four hours hidden and unleased. T3's
/// `AGENT_TAB_IDLE_MS` is 30 minutes; a caller that only reaps agent-owned
/// tabs can pass that shorter value to `TabLifetime::new`.
#[allow(
    dead_code,
    reason = "TAB-08's idle policy is tested; wiring a safe sweep is the next path"
)]
pub(crate) const IDLE_AFTER_MS: u64 = 4 * 60 * 60 * 1_000;
/// Leases one tab may hold before acquisition refuses, so a bug cannot grow
/// the map without bound.
#[allow(dead_code, reason = "used by the TAB-08 lease policy")]
const MAX_LEASES: usize = 64;

fn is_false(value: &bool) -> bool {
    !*value
}

/// One tab in the durable record. No id: restart mints a new one.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct SavedTab {
    /// The safe URL: no userinfo, query or fragment.
    pub(crate) url: String,
    pub(crate) pinned: bool,
    /// W07's narrow profile identifier, only when this app owns its storage.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) profile: Option<String>,
    /// True only for an agent-created ordinary tab. Absence is the person's
    /// ordinary persistent default; there is no second aliasing marker.
    #[serde(default, skip_serializing_if = "is_false")]
    pub(crate) agent_ephemeral: bool,
}

/// One thread's durable Browser tabs, in the strip's exact order. Duplicate
/// URLs stay duplicate: they are separate pages with separate new ids on
/// restore.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct ThreadTabs {
    pub(crate) thread: String,
    pub(crate) tabs: Vec<SavedTab>,
    /// Index into `tabs`; clamped when tabs are dropped.
    pub(crate) selected: usize,
    /// Seconds since 1970, so save keeps the newest threads.
    pub(crate) at: u64,
}

/// What one restored thread got. The ids are fresh registry ids; `profiles`
/// is parallel to them, so W07 can bind the page to the profile it was saved
/// with. `skipped` counts saved tabs this launch did not restore.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct RestoredThread {
    pub(crate) ids: Vec<String>,
    #[allow(
        dead_code,
        reason = "the registry holds the selection; tests assert it"
    )]
    pub(crate) selected: Option<String>,
    pub(crate) pinned: HashSet<String>,
    #[allow(
        dead_code,
        reason = "W07 binds the profile once named profiles are owned"
    )]
    pub(crate) profiles: Vec<Option<String>>,
    #[allow(dead_code, reason = "tests report how many saved tabs were skipped")]
    pub(crate) skipped: usize,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LifetimeFile {
    version: u32,
    threads: Vec<ThreadTabs>,
}

/// A tab's URL as the durable file may keep it: HTTP(S) only, no userinfo,
/// and no query or fragment (either can carry a one-time credential). The
/// path and port stay.
pub(crate) fn safe_url(raw: &str) -> Option<String> {
    let raw = raw.trim();
    if raw.is_empty() || raw.len() > MAX_URL || raw.chars().any(char::is_control) {
        return None;
    }
    let (scheme, rest) = raw.split_once("://")?;
    if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
        return None;
    }
    let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..authority_end];
    if authority.is_empty()
        || authority.contains('@')
        || authority
            .chars()
            .any(|c| c.is_whitespace() || c.is_control())
    {
        return None;
    }
    let path = rest[authority_end..]
        .split(['?', '#'])
        .next()
        .unwrap_or_default();
    let safe = format!("{}://{}{}", scheme.to_ascii_lowercase(), authority, path);
    if safe.len() > MAX_URL || threadbear_web::site(&safe).is_none() {
        return None;
    }
    Some(safe)
}

/// A thread or profile identifier: no paths, schemes, whitespace or control
/// characters. Profiles are deliberately narrower than thread ids.
fn safe_profile(raw: &str) -> Option<String> {
    let raw = raw.trim();
    if raw.is_empty()
        || raw.len() > MAX_PROFILE
        || !raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return None;
    }
    Some(raw.to_owned())
}

fn safe_thread(raw: &str) -> Option<String> {
    let raw = raw.trim();
    if raw.is_empty()
        || raw.len() > MAX_ID
        || raw.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return None;
    }
    Some(raw.to_owned())
}

/// Keep what the durable file may carry, bounded and in order: newest threads
/// first, at most `MAX_THREADS`, at most `MAX_TABS_PER_THREAD` tabs each, and
/// only safe URLs/profiles. Duplicate URLs are not deduplicated. A profile
/// that fails the narrow check drops its tab rather than restoring it under
/// the wrong profile.
fn normalize(records: impl IntoIterator<Item = ThreadTabs>) -> Vec<ThreadTabs> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for record in records {
        let ThreadTabs {
            thread: raw_thread,
            tabs: raw_tabs,
            selected,
            at,
        } = record;
        let Some(thread) = safe_thread(&raw_thread) else {
            continue;
        };
        if seen.contains(&thread) {
            continue;
        }
        let mut tabs = Vec::new();
        let mut selected_after = None;
        for (index, mut tab) in raw_tabs.into_iter().enumerate() {
            if tabs.len() == MAX_TABS_PER_THREAD {
                break;
            }
            let Some(url) = safe_url(&tab.url) else {
                continue;
            };
            if let Some(profile) = tab.profile.as_deref() {
                let Some(profile) = safe_profile(profile) else {
                    continue;
                };
                tab.profile = Some(profile);
            }
            tab.url = url;
            if index == selected {
                selected_after = Some(tabs.len());
            }
            tabs.push(tab);
        }
        if tabs.is_empty() {
            continue;
        }
        // A dropped tab before the selected one moves the index down with
        // it; a dropped selected tab falls back to the first, never to
        // whichever tab happened to take its old number.
        let selected = selected_after
            .unwrap_or(0)
            .min(tabs.len().saturating_sub(1));
        seen.insert(thread.clone());
        out.push(ThreadTabs {
            thread,
            tabs,
            selected,
            at,
        });
    }
    out.sort_by_key(|entry| std::cmp::Reverse(entry.at));
    out.truncate(MAX_THREADS);
    out
}

fn file() -> PathBuf {
    RunnerConfig::from_env()
        .home
        .join("desktop-browser-tabs.json")
}

pub(crate) fn load() -> Vec<ThreadTabs> {
    load_from(&file())
}

fn load_from(path: &Path) -> Vec<ThreadTabs> {
    let meta = match std::fs::metadata(path) {
        Ok(meta) if meta.is_file() && meta.len() <= MAX_BYTES => meta,
        _ => return Vec::new(),
    };
    if meta.len() == 0 {
        return Vec::new();
    }
    let bytes = match std::fs::read(path) {
        Ok(bytes) if bytes.len() as u64 <= MAX_BYTES => bytes,
        _ => return Vec::new(),
    };
    let Ok(file) = serde_json::from_slice::<LifetimeFile>(&bytes) else {
        return Vec::new();
    };
    if file.version != FORMAT_VERSION {
        return Vec::new();
    }
    normalize(file.threads)
}

fn save_to(path: &Path, records: &[ThreadTabs]) {
    let records = normalize(records.to_vec());
    if records.is_empty() {
        // Closing every tab clears the old restart data too.
        let _ = std::fs::remove_file(path);
        return;
    }
    let Some(bytes) = encode(&records) else {
        return;
    };
    let _ = threadbear_core::private_file::write(path, &bytes);
}

/// Replace one thread's record in the file, leaving every other thread's
/// alone. `None` removes it (its last tab closed); `keep` drops records for
/// threads this launch no longer has. Reading the file first is what stops a
/// save for the thread on show from wiping the others.
pub(crate) fn save_thread(thread: &str, record: Option<ThreadTabs>, keep: impl Fn(&str) -> bool) {
    save_thread_to(&file(), thread, record, keep);
}

fn save_thread_to(
    path: &Path,
    thread: &str,
    record: Option<ThreadTabs>,
    keep: impl Fn(&str) -> bool,
) {
    let mut records = load_from(path);
    records.retain(|saved| saved.thread != thread);
    if let Some(record) = record.filter(|saved| saved.thread == thread) {
        records.push(record);
    }
    records.retain(|saved| keep(&saved.thread));
    save_to(path, &records);
}

/// A deleted thread's tabs must not come back.
pub(crate) fn remove_thread(thread: &str) {
    save_thread(thread, None, |_| true);
}

/// Serialize within `MAX_BYTES` by dropping the oldest threads first, then
/// the last tabs of the last remaining thread.
fn encode(records: &[ThreadTabs]) -> Option<Vec<u8>> {
    let mut records = records.to_vec();
    loop {
        let file = LifetimeFile {
            version: FORMAT_VERSION,
            threads: records.clone(),
        };
        let bytes = serde_json::to_vec(&file).ok()?;
        if bytes.len() as u64 <= MAX_BYTES {
            return Some(bytes);
        }
        if records.len() > 1 {
            records.pop();
            continue;
        }
        let thread = records.first_mut()?;
        if thread.tabs.len() > 1 {
            thread.tabs.pop();
            thread.selected = thread.selected.min(thread.tabs.len().saturating_sub(1));
            continue;
        }
        return None;
    }
}

/// Build a durable record from live tabs the pane owns. No ids or handles:
/// only safe URLs, order, pin, optional narrow profile and the selected id's
/// position. Duplicate URLs stay separate.
#[cfg(test)]
pub(crate) fn record_tabs(
    thread: &str,
    tabs: &[super::BrowserTab],
    selected: Option<&str>,
    pinned: &HashSet<String>,
    at: u64,
) -> Option<ThreadTabs> {
    record_tabs_with(thread, tabs, selected, pinned, at, |_| None)
}

pub(crate) fn record_tabs_with(
    thread: &str,
    tabs: &[super::BrowserTab],
    selected: Option<&str>,
    pinned: &HashSet<String>,
    at: u64,
    profile_of: impl Fn(&super::BrowserTab) -> Option<String>,
) -> Option<ThreadTabs> {
    let thread = safe_thread(thread)?;
    let mut saved = Vec::new();
    let mut selected_index = None;
    for tab in tabs {
        if tab.isolated {
            continue;
        }
        let Some(url) = safe_url(&tab.url) else {
            continue;
        };
        let is_selected = selected == Some(tab.id.as_str());
        let profile = match profile_of(tab) {
            Some(profile) => match safe_profile(&profile) {
                Some(profile) => Some(profile),
                None => continue,
            },
            None => None,
        };
        saved.push(SavedTab {
            url,
            pinned: pinned.contains(&tab.id),
            profile,
            agent_ephemeral: tab.agent_ephemeral,
        });
        if is_selected {
            selected_index = Some(saved.len() - 1);
        }
    }
    if saved.is_empty() {
        return None;
    }
    Some(ThreadTabs {
        thread,
        selected: selected_index.unwrap_or(0),
        tabs: saved,
        at,
    })
}

impl super::BrowserTabs {
    /// This thread's durable record, if it has any safe page. Reads the
    /// registry's selected tab and the pane's pins; never page state.
    #[cfg(test)]
    pub(super) fn lifetime_record(
        &self,
        thread: &str,
        pinned: &HashSet<String>,
        at: u64,
    ) -> Option<ThreadTabs> {
        let tabs = self.tabs.get(thread)?;
        let selected = self.selected.get(thread).map(String::as_str);
        record_tabs(thread, tabs, selected, pinned, at)
    }

    /// Restore one thread with fresh ids, in the record's exact order. A
    /// second call on a thread that already has tabs is a no-op, so a
    /// once-only caller cannot duplicate them. `profile_available` is W07's
    /// answer for a named profile; a tab whose profile is unavailable is
    /// dropped and the selected index falls back to the first restorable tab.
    #[cfg(test)]
    pub(super) fn restore_lifetime(&mut self, record: &ThreadTabs) -> RestoredThread {
        self.restore_lifetime_with(record, |_| true)
    }

    pub(super) fn restore_lifetime_with(
        &mut self,
        record: &ThreadTabs,
        profile_available: impl Fn(&str) -> bool,
    ) -> RestoredThread {
        let mut restored = RestoredThread {
            skipped: record.tabs.len(),
            ..Default::default()
        };
        if self
            .tabs
            .get(&record.thread)
            .is_some_and(|tabs| !tabs.is_empty())
        {
            return restored;
        }
        let Some(thread) = safe_thread(&record.thread) else {
            return restored;
        };
        let selected_at = record.selected.min(record.tabs.len().saturating_sub(1));
        let mut selected = None;
        for (index, saved) in record.tabs.iter().enumerate() {
            if restored.ids.len() == MAX_TABS_PER_THREAD {
                break;
            }
            let Some(url) = safe_url(&saved.url) else {
                continue;
            };
            if let Some(profile) = saved.profile.as_deref() {
                if safe_profile(profile).is_none() || !profile_available(profile) {
                    continue;
                }
            }
            let Some(mut tab) = self.add(&thread, &url) else {
                break;
            };
            tab.agent_ephemeral = saved.agent_ephemeral;
            if let Some(stored) = self
                .tabs
                .get_mut(&thread)
                .and_then(|tabs| tabs.iter_mut().find(|candidate| candidate.id == tab.id))
            {
                stored.agent_ephemeral = saved.agent_ephemeral;
            }
            if index == selected_at {
                selected = Some(tab.id.clone());
            }
            if saved.pinned {
                restored.pinned.insert(tab.id.clone());
            }
            restored.profiles.push(saved.profile.clone());
            restored.ids.push(tab.id);
        }
        restored.skipped = restored.skipped.saturating_sub(restored.ids.len());
        restored.selected = selected.or_else(|| restored.ids.first().cloned());
        if let Some(selected) = &restored.selected {
            self.selected.insert(thread, selected.clone());
        }
        restored
    }
}

/// One kind of live work that keeps an idle tab from being reclaimed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[allow(
    dead_code,
    reason = "TAB-08's lease kinds are tested; the sweep comes next"
)]
pub(crate) enum LeaseKind {
    /// The page is on show.
    Visible,
    /// A person or automation is typing/clicking in it.
    Input,
    /// A screenshot, recording or annotation capture is reading it.
    Capture,
    /// A page annotation/editor is open on it.
    Annotation,
}

/// A held protection. Releasing one that has already been replaced or whose
/// tab was closed is a no-op: a late release cannot unlock a newer lease.
#[derive(Clone, Debug, PartialEq, Eq)]
#[allow(dead_code, reason = "TAB-08's leases are tested; the sweep comes next")]
pub(crate) struct Lease {
    tab: String,
    id: u64,
}

#[allow(dead_code, reason = "TAB-08's per-tab policy state")]
struct LifetimeTab {
    worktree: String,
    idle_since: u64,
    pinned: bool,
    leases: HashMap<u64, LeaseKind>,
}

/// Bounded, lease-aware idle policy. The app owns one beside its tab registry;
/// this type holds no page, profile or session state.
#[allow(
    dead_code,
    reason = "TAB-08's bounded lifetime policy is tested; the sweep is not wired yet"
)]
pub(crate) struct TabLifetime {
    tabs: HashMap<String, LifetimeTab>,
    next_lease: u64,
    max_live: usize,
    idle_after_ms: u64,
}

#[allow(dead_code, reason = "TAB-08's default idle window")]
impl Default for TabLifetime {
    fn default() -> Self {
        Self::new(super::BROWSER_CAPACITY, IDLE_AFTER_MS)
    }
}

#[allow(
    dead_code,
    reason = "TAB-08's policy is tested; the sweep is the next path"
)]
impl TabLifetime {
    pub(crate) fn new(max_live: usize, idle_after_ms: u64) -> Self {
        Self {
            tabs: HashMap::new(),
            next_lease: 0,
            max_live,
            idle_after_ms,
        }
    }

    /// Track a live tab in its worktree. Existing tabs cannot move between
    /// worktrees; a new one is refused once the bounded capacity is full.
    pub(crate) fn track(&mut self, tab: &str, worktree: &str, now: u64) -> bool {
        if tab.is_empty() || worktree.is_empty() {
            return false;
        }
        if let Some(existing) = self.tabs.get_mut(tab) {
            if existing.worktree != worktree {
                return false;
            }
            existing.idle_since = now;
            return true;
        }
        if self.tabs.len() >= self.max_live {
            return false;
        }
        self.tabs.insert(
            tab.to_owned(),
            LifetimeTab {
                worktree: worktree.to_owned(),
                idle_since: now,
                pinned: false,
                leases: HashMap::new(),
            },
        );
        true
    }

    pub(crate) fn touch(&mut self, tab: &str, now: u64) -> bool {
        let Some(tab) = self.tabs.get_mut(tab) else {
            return false;
        };
        tab.idle_since = now;
        true
    }

    pub(crate) fn set_pinned(&mut self, tab: &str, pinned: bool) -> bool {
        let Some(tab) = self.tabs.get_mut(tab) else {
            return false;
        };
        tab.pinned = pinned;
        true
    }

    /// Take one lease of `kind`. Bounded, and only for a tracked tab. The
    /// handle names the tab it was taken for, so a release can never land on
    /// another one (an earlier version stored an empty name here, and every
    /// release quietly failed).
    pub(crate) fn acquire(&mut self, tab_id: &str, kind: LeaseKind) -> Option<Lease> {
        let tab = self.tabs.get_mut(tab_id)?;
        if tab.leases.len() >= MAX_LEASES {
            return None;
        }
        self.next_lease = self.next_lease.checked_add(1)?;
        let id = self.next_lease;
        tab.leases.insert(id, kind);
        Some(Lease {
            tab: tab_id.to_owned(),
            id,
        })
    }

    /// Release a current lease. A stale or already-released handle returns
    /// false and leaves the tab's newer protections alone.
    pub(crate) fn release(&mut self, lease: &Lease, now: u64) -> bool {
        let Some(tab) = self.tabs.get_mut(&lease.tab) else {
            return false;
        };
        if tab.leases.remove(&lease.id).is_none() {
            return false;
        }
        tab.idle_since = now;
        true
    }

    pub(crate) fn protected(&self, tab: &str) -> bool {
        self.tabs.get(tab).is_some_and(|tab| !tab.leases.is_empty())
    }

    pub(crate) fn is_pinned(&self, tab: &str) -> bool {
        self.tabs.get(tab).is_some_and(|tab| tab.pinned)
    }

    /// Whether this worktree's tab may be closed now: tracked there, not
    /// pinned, no lease, and idle long enough.
    pub(crate) fn may_close(&self, tab: &str, now: u64, worktree: &str) -> bool {
        let Some(state) = self.tabs.get(tab) else {
            return false;
        };
        state.worktree == worktree
            && !state.pinned
            && state.leases.is_empty()
            && now.saturating_sub(state.idle_since) >= self.idle_after_ms
    }

    /// The longest-idle closable tab in one worktree, if any. Only a
    /// candidate: the caller closes it and then calls `closed`.
    pub(crate) fn reclaim(&self, now: u64, worktree: &str) -> Option<String> {
        self.tabs
            .iter()
            .filter(|(_, state)| {
                state.worktree == worktree
                    && !state.pinned
                    && state.leases.is_empty()
                    && now.saturating_sub(state.idle_since) >= self.idle_after_ms
            })
            .min_by_key(|(_, state)| state.idle_since)
            .map(|(tab, _)| tab.clone())
    }

    /// The tab is gone, with whatever leases it held. A later release of one
    /// of those leases cannot match a new tab with the same id.
    pub(crate) fn closed(&mut self, tab: &str) -> bool {
        self.tabs.remove(tab).is_some()
    }

    pub(crate) fn len(&self) -> usize {
        self.tabs.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn saved(url: &str, pinned: bool, profile: Option<&str>) -> SavedTab {
        SavedTab {
            url: url.to_owned(),
            pinned,
            profile: profile.map(str::to_owned),
            agent_ephemeral: false,
        }
    }

    fn scratch(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("tb-browser-lifetime-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn safe_urls_drop_userinfo_query_and_fragment() {
        assert_eq!(
            safe_url(" https://example.com/a/b?token=secret#access_token=x "),
            Some("https://example.com/a/b".into())
        );
        assert_eq!(
            safe_url("https://example.com"),
            Some("https://example.com".into())
        );
        assert_eq!(safe_url("https://user:pass@example.com/a"), None);
        assert_eq!(safe_url("https://example.com@evil.test/a"), None);
        assert_eq!(safe_url("javascript:alert(1)"), None);
        assert_eq!(safe_url("file:///etc/passwd"), None);
        assert_eq!(safe_url("data:text/html,bar"), None);
        assert_eq!(safe_url(""), None);
        assert_eq!(safe_url("https://example.com/a\nb"), None);
    }

    #[test]
    fn a_round_trip_keeps_exact_order_duplicates_selection_and_pins() {
        let dir = scratch("round-trip");
        let path = dir.join("tabs.json");
        let record = ThreadTabs {
            thread: "thread-1".into(),
            tabs: vec![
                saved("https://a.test/", true, None),
                saved("https://a.test/", false, None),
                saved("https://b.test/path?x=1#y", false, Some("work")),
            ],
            selected: 1,
            at: 7,
        };
        save_to(&path, std::slice::from_ref(&record));
        let back = load_from(&path);
        assert_eq!(back.len(), 1);
        assert_eq!(back[0].tabs.len(), 3);
        assert_eq!(back[0].tabs[0].url, "https://a.test/");
        assert_eq!(back[0].tabs[1].url, "https://a.test/");
        assert_eq!(back[0].tabs[2].url, "https://b.test/path");
        assert_eq!(back[0].tabs[2].profile.as_deref(), Some("work"));
        assert_eq!(back[0].selected, 1);
        assert!(back[0].tabs[0].pinned);
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(!text.contains("\"id\""));
        assert!(!text.contains("\"ref\""));
        assert!(!text.contains("access_token"));
        assert!(!text.contains("token=secret"));
        assert!(!text.contains("draft"));
        assert!(!text.contains("prompt"));
        assert!(!text.contains("renderer"));
        assert!(!text.contains("control"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn save_keeps_the_newest_bounded_number_of_threads_and_tabs() {
        let dir = scratch("bounded");
        let path = dir.join("tabs.json");
        let records: Vec<_> = (0..MAX_THREADS + 5)
            .map(|i| ThreadTabs {
                thread: format!("thread-{i}"),
                tabs: (0..MAX_TABS_PER_THREAD + 3)
                    .map(|j| saved(&format!("https://t{i}.test/{j}"), false, None))
                    .collect(),
                selected: 0,
                at: i as u64,
            })
            .collect();
        save_to(&path, &records);
        let back = load_from(&path);
        assert_eq!(back.len(), MAX_THREADS);
        assert_eq!(back[0].thread, format!("thread-{}", MAX_THREADS + 4));
        assert!(!back.iter().any(|record| record.thread == "thread-0"));
        assert!(back
            .iter()
            .all(|record| record.tabs.len() == MAX_TABS_PER_THREAD));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn corrupt_wrong_version_and_oversized_files_read_as_nothing() {
        let dir = scratch("corrupt");
        let path = dir.join("tabs.json");
        std::fs::write(&path, b"not json").unwrap();
        assert!(load_from(&path).is_empty());
        std::fs::write(&path, br#"{"version":99,"threads":[]}"#).unwrap();
        assert!(load_from(&path).is_empty());
        std::fs::write(&path, vec![b'x'; MAX_BYTES as usize + 1]).unwrap();
        assert!(load_from(&path).is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn an_unsafe_or_invalid_profile_tab_is_dropped_before_it_is_saved() {
        let dir = scratch("unsafe");
        let path = dir.join("tabs.json");
        let record = ThreadTabs {
            thread: "thread-1".into(),
            tabs: vec![
                saved("https://a.test/", false, None),
                saved("https://user:pass@b.test/", false, None),
                saved("https://c.test/x?token=1", false, None),
                saved("https://d.test/", false, Some("persist:work")),
            ],
            selected: 2,
            at: 1,
        };
        save_to(&path, &[record]);
        let back = load_from(&path);
        assert_eq!(back[0].tabs.len(), 2);
        assert_eq!(back[0].tabs[0].url, "https://a.test/");
        assert_eq!(back[0].tabs[1].url, "https://c.test/x");
        assert_eq!(back[0].selected, 1);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn dropping_a_tab_before_the_selection_keeps_the_same_page_selected() {
        let dir = scratch("selected-shift");
        let path = dir.join("tabs.json");
        let record = ThreadTabs {
            thread: "thread-1".into(),
            tabs: vec![
                saved("https://a.test/", false, None),
                saved("https://user:pass@b.test/", false, None),
                saved("https://c.test/", false, None),
                saved("https://d.test/", false, None),
            ],
            // c, once the unsafe b is dropped, is the second tab not the third.
            selected: 2,
            at: 1,
        };
        save_to(&path, &[record]);
        let back = load_from(&path);
        assert_eq!(
            back[0]
                .tabs
                .iter()
                .map(|tab| tab.url.as_str())
                .collect::<Vec<_>>(),
            vec!["https://a.test/", "https://c.test/", "https://d.test/"]
        );
        assert_eq!(back[0].selected, 1);
        assert_eq!(back[0].tabs[back[0].selected].url, "https://c.test/");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn saving_one_thread_replaces_only_its_record_and_can_remove_it() {
        let dir = scratch("thread-save");
        let path = dir.join("tabs.json");
        let first = ThreadTabs {
            thread: "thread-1".into(),
            tabs: vec![saved("https://a.test/", false, None)],
            selected: 0,
            at: 1,
        };
        let second = ThreadTabs {
            thread: "thread-2".into(),
            tabs: vec![saved("https://b.test/", true, None)],
            selected: 0,
            at: 2,
        };
        save_to(&path, &[first, second.clone()]);
        let updated = ThreadTabs {
            thread: "thread-1".into(),
            tabs: vec![
                saved("https://a.test/", false, None),
                saved("https://c.test/", false, None),
            ],
            selected: 1,
            at: 3,
        };
        save_thread_to(&path, "thread-1", Some(updated.clone()), |_| true);
        let back = load_from(&path);
        assert_eq!(back.len(), 2);
        assert!(back.iter().any(|record| record == &updated));
        assert!(back.iter().any(|record| record == &second));

        save_thread_to(&path, "thread-2", None, |_| true);
        let back = load_from(&path);
        assert_eq!(back, vec![updated]);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn product_restore_skips_an_unknown_profile_instead_of_using_a_default() {
        let mut tabs = super::super::BrowserTabs::default();
        let record = ThreadTabs {
            thread: "thread-1".into(),
            tabs: vec![
                saved("https://private.test/", false, Some("work")),
                saved("https://plain.test/", false, None),
                saved("https://other.test/", true, Some("personal")),
            ],
            selected: 0,
            at: 1,
        };
        // This build has no named profiles (W07 owns them): every one is
        // unknown, so those tabs are skipped, never opened under the default.
        let restored = tabs.restore_lifetime_with(&record, |_| false);
        assert_eq!(restored.ids.len(), 1);
        assert_eq!(restored.skipped, 2);
        assert_eq!(restored.profiles, vec![None]);
        assert_eq!(restored.selected.as_deref(), Some(restored.ids[0].as_str()));
        let live = &tabs.tabs["thread-1"];
        assert_eq!(live.len(), 1);
        assert_eq!(live[0].url, "https://plain.test/");
        assert!(restored.pinned.is_empty());
    }

    #[test]
    fn restoring_a_thread_leaves_another_threads_live_tabs_alone() {
        let mut tabs = super::super::BrowserTabs::default();
        let live = tabs.add("thread-b", "https://live.test/").unwrap();
        tabs.selected.insert("thread-b".into(), live.id.clone());
        let record = ThreadTabs {
            thread: "thread-a".into(),
            tabs: vec![saved("https://saved.test/", false, None)],
            selected: 0,
            at: 1,
        };
        let restored = tabs.restore_lifetime(&record);
        assert_eq!(restored.ids.len(), 1);
        assert_eq!(tabs.tabs["thread-b"].len(), 1);
        assert_eq!(tabs.tabs["thread-b"][0].id, live.id);
        assert_eq!(tabs.selected["thread-b"], live.id);

        // A live tab already in this thread wins: the old record does not
        // replace it or sit beside it.
        let newer = tabs.add("thread-a", "https://newer.test/").unwrap();
        let again = tabs.restore_lifetime(&record);
        assert!(again.ids.is_empty());
        assert_eq!(tabs.tabs["thread-a"].len(), 1);
        assert_eq!(tabs.tabs["thread-a"][0].id, newer.id);
    }

    #[test]
    fn restore_mints_new_ids_in_order_and_keeps_pin_and_selection() {
        let mut tabs = super::super::BrowserTabs::default();
        let record = ThreadTabs {
            thread: "thread-1".into(),
            tabs: vec![
                saved("https://a.test/", true, None),
                saved("https://a.test/", false, None),
                saved("https://b.test/", false, None),
            ],
            selected: 1,
            at: 1,
        };
        let restored = tabs.restore_lifetime(&record);
        assert_eq!(restored.ids.len(), 3);
        assert_eq!(restored.profiles.len(), 3);
        assert_eq!(restored.skipped, 0);
        assert_ne!(restored.ids[0], restored.ids[1]);
        assert_eq!(restored.selected.as_deref(), Some(restored.ids[1].as_str()));
        assert!(restored.pinned.contains(&restored.ids[0]));
        let live = &tabs.tabs["thread-1"];
        assert_eq!(live.len(), 3);
        assert_eq!(live[0].url, "https://a.test/");
        assert_eq!(live[1].url, "https://a.test/");
        assert_eq!(live[2].url, "https://b.test/");
        assert_eq!(tabs.selected["thread-1"], restored.ids[1]);
        let again = tabs.restore_lifetime(&record);
        assert!(again.ids.is_empty());
        assert_eq!(tabs.tabs["thread-1"].len(), 3);
    }

    #[test]
    fn agent_ephemeral_provenance_is_recorded_and_restored_exactly() {
        let mut registry = super::super::BrowserTabs::default();
        let human = registry.add("thread", "https://human.test/").unwrap();
        let mut agent = registry.add("thread", "https://agent.test/").unwrap();
        agent.agent_ephemeral = true;
        let record = record_tabs("thread", &[human, agent], None, &HashSet::new(), 1).unwrap();
        assert!(!record.tabs[0].agent_ephemeral);
        assert!(record.tabs[1].agent_ephemeral);

        let mut restored_registry = super::super::BrowserTabs::default();
        let restored = restored_registry.restore_lifetime(&record);
        let live = &restored_registry.tabs["thread"];
        assert!(!live[0].agent_ephemeral);
        assert!(live[1].agent_ephemeral);
        assert_eq!(restored.ids.len(), 2);
    }

    #[test]
    fn missing_provenance_defaults_to_the_human_persistent_default() {
        let saved: SavedTab = serde_json::from_str(r#"{"url":"https://old.test/"}"#).unwrap();
        assert!(!saved.agent_ephemeral);
        let json = serde_json::to_value(&saved).unwrap();
        assert!(json.get("agentEphemeral").is_none());
        let mut restored_registry = super::super::BrowserTabs::default();
        restored_registry.restore_lifetime(&ThreadTabs {
            thread: "thread".to_owned(),
            tabs: vec![saved.clone()],
            ..Default::default()
        });
        assert!(!restored_registry.tabs["thread"][0].agent_ephemeral);
        let mut agent = saved.clone();
        agent.agent_ephemeral = true;
        assert_eq!(
            serde_json::to_value(&agent).unwrap()["agentEphemeral"],
            serde_json::json!(true)
        );
    }

    #[test]
    fn temporary_tabs_are_omitted_from_the_restart_record() {
        let mut registry = super::super::BrowserTabs::default();
        let saved = registry.add("thread", "https://saved.test/").unwrap();
        let mut temporary = registry.add("thread", "https://private.test/").unwrap();
        temporary.isolated = true;
        let record = record_tabs(
            "thread",
            &[saved, temporary.clone()],
            Some(&temporary.id),
            &HashSet::new(),
            1,
        )
        .unwrap();
        assert_eq!(record.tabs.len(), 1);
        assert_eq!(record.tabs[0].url, "https://saved.test/");
        assert_eq!(record.selected, 0);
    }

    #[test]
    fn restore_stops_at_registry_capacity_and_never_duplicates_on_retry() {
        let mut tabs = super::super::BrowserTabs::default();
        let record = ThreadTabs {
            thread: "thread-1".into(),
            tabs: (0..super::super::BROWSER_CAPACITY + 3)
                .map(|i| saved(&format!("https://t{i}.test/"), false, None))
                .collect(),
            selected: super::super::BROWSER_CAPACITY,
            at: 1,
        };
        let restored = tabs.restore_lifetime(&record);
        assert_eq!(restored.ids.len(), super::super::BROWSER_CAPACITY);
        assert!(restored.skipped >= 3);
        assert_eq!(restored.selected.as_deref(), Some(restored.ids[0].as_str()));
        let again = tabs.restore_lifetime(&record);
        assert!(again.ids.is_empty());
    }

    #[test]
    fn an_unavailable_profile_is_skipped_and_selection_falls_back() {
        let mut tabs = super::super::BrowserTabs::default();
        let record = ThreadTabs {
            thread: "thread-1".into(),
            tabs: vec![
                saved("https://a.test/", false, Some("work")),
                saved("https://b.test/", false, Some("personal")),
                saved("https://c.test/", true, Some("work")),
            ],
            selected: 1,
            at: 1,
        };
        let restored = tabs.restore_lifetime_with(&record, |profile| profile == "work");
        assert_eq!(restored.ids.len(), 2);
        assert_eq!(restored.skipped, 1);
        assert_eq!(
            restored.profiles,
            vec![Some("work".into()), Some("work".into())]
        );
        assert_eq!(restored.selected.as_deref(), Some(restored.ids[0].as_str()));
        assert!(restored.pinned.contains(&restored.ids[1]));
        let live = &tabs.tabs["thread-1"];
        assert_eq!(live[0].url, "https://a.test/");
        assert_eq!(live[1].url, "https://c.test/");
    }

    #[test]
    fn lifetime_record_drops_unsafe_tabs_and_moves_selection_to_the_safe_index() {
        let mut tabs = super::super::BrowserTabs::default();
        let first = tabs.add("thread-1", "https://a.test/").unwrap();
        let unsafe_tab = tabs.add("thread-1", "https://u:p@b.test/").unwrap();
        let third = tabs.add("thread-1", "https://c.test/path?q=1").unwrap();
        tabs.selected.insert("thread-1".into(), third.id);
        let pins = HashSet::from([first.id]);
        let record = tabs.lifetime_record("thread-1", &pins, 9).unwrap();
        assert_eq!(record.tabs.len(), 2);
        assert_eq!(record.tabs[0].url, "https://a.test/");
        assert_eq!(record.tabs[1].url, "https://c.test/path");
        assert_eq!(record.selected, 1);
        assert!(record.tabs[0].pinned);
        assert!(!record.tabs[1].pinned);
        assert!(!record.tabs.iter().any(|tab| tab.url.contains("u:p")));
        assert_ne!(record.tabs[0].url, unsafe_tab.url);
    }

    #[test]
    fn every_kind_of_lease_protects_an_idle_tab_until_a_current_release() {
        let mut lifetime = TabLifetime::new(4, 1_000);
        assert!(lifetime.track("a", "worktree-1", 0));
        for kind in [
            LeaseKind::Visible,
            LeaseKind::Input,
            LeaseKind::Capture,
            LeaseKind::Annotation,
        ] {
            let lease = lifetime.acquire("a", kind).unwrap();
            assert!(lifetime.protected("a"));
            assert!(!lifetime.may_close("a", 10_000, "worktree-1"));
            assert_eq!(lifetime.reclaim(10_000, "worktree-1"), None);
            assert!(lifetime.release(&lease, 9_000));
            assert!(!lifetime.protected("a"));
            assert!(!lifetime.may_close("a", 9_500, "worktree-1"));
            assert!(lifetime.may_close("a", 10_000, "worktree-1"));
        }
    }

    #[test]
    fn a_lease_names_its_own_tab_so_release_unlocks_only_it() {
        let mut lifetime = TabLifetime::new(2, 1_000);
        assert!(lifetime.track("a", "worktree-1", 0));
        assert!(lifetime.track("b", "worktree-1", 0));
        let a = lifetime.acquire("a", LeaseKind::Input).unwrap();
        let b = lifetime.acquire("b", LeaseKind::Input).unwrap();
        assert!(lifetime.release(&b, 1_000));
        assert!(lifetime.protected("a"));
        assert!(!lifetime.protected("b"));
        assert!(!lifetime.may_close("a", 5_000, "worktree-1"));
        assert!(lifetime.may_close("b", 2_000, "worktree-1"));
        assert!(lifetime.release(&a, 1_000));
        assert!(lifetime.may_close("a", 2_000, "worktree-1"));
    }

    #[test]
    fn a_stale_release_cannot_unlock_a_new_tab_with_the_same_id() {
        let mut lifetime = TabLifetime::new(2, 1_000);
        assert!(lifetime.track("a", "worktree-1", 0));
        let old = lifetime.acquire("a", LeaseKind::Visible).unwrap();
        assert!(lifetime.closed("a"));
        assert!(lifetime.track("a", "worktree-1", 0));
        let current = lifetime.acquire("a", LeaseKind::Input).unwrap();
        assert!(!lifetime.release(&old, 5_000));
        assert!(lifetime.protected("a"));
        assert!(!lifetime.may_close("a", 10_000, "worktree-1"));
        assert!(lifetime.release(&current, 5_000));
        assert!(lifetime.may_close("a", 6_000, "worktree-1"));
    }

    #[test]
    fn reclamation_stays_in_one_worktree_and_skips_pins() {
        let mut lifetime = TabLifetime::new(4, 5_000);
        assert!(lifetime.track("a", "worktree-1", 0));
        assert!(lifetime.track("b", "worktree-2", 0));
        assert!(lifetime.track("c", "worktree-1", 10));
        assert!(lifetime.set_pinned("a", true));
        // b is idle but belongs to worktree-2; a is pinned; c is not idle yet.
        assert_eq!(lifetime.reclaim(4_000, "worktree-1"), None);
        assert_eq!(lifetime.reclaim(4_000, "worktree-2"), None);
        assert_eq!(lifetime.reclaim(5_000, "worktree-2"), Some("b".into()));
        assert!(lifetime.touch("c", 4_500));
        assert_eq!(lifetime.reclaim(5_400, "worktree-1"), None);
        assert_eq!(lifetime.reclaim(9_500, "worktree-1"), Some("c".into()));
        assert!(!lifetime.may_close("a", 100_000, "worktree-1"));
        assert!(!lifetime.may_close("b", 100_000, "worktree-1"));
    }

    #[test]
    fn capacity_is_bounded_for_tabs_and_leases() {
        let mut lifetime = TabLifetime::new(1, 1_000);
        assert!(lifetime.track("a", "worktree-1", 0));
        assert!(!lifetime.track("b", "worktree-1", 0));
        assert!(!lifetime.track("a", "worktree-2", 0));
        assert_eq!(lifetime.len(), 1);
        let mut leases = Vec::new();
        for _ in 0..MAX_LEASES {
            leases.push(lifetime.acquire("a", LeaseKind::Input).unwrap());
        }
        assert!(lifetime.acquire("a", LeaseKind::Input).is_none());
        for lease in leases {
            assert!(lifetime.release(&lease, 2_000));
        }
        assert!(lifetime.may_close("a", 3_000, "worktree-1"));
    }
}

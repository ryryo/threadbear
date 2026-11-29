//! The tab-clone decision for the embedded Browser.
//!
//! A clone is deliberately small: it copies one live Browser tab's committed
//! web address into a fresh page under a different named profile. It never
//! moves the source page, reads its DOM, copies cookies/local storage/history
//! or opens a browser database. The source tab and the conversation's draft
//! stay exactly where they are.
//!
//! Orca's fixed `browser-tab-profile-clone.ts` at
//! `1d0435cbba5ac4665fe71b2db2e3486fb2920005` does the same: it resolves the
//! source page and target profile, then creates a new page beside the source.
//! Threadbear's existing `ClonePlan`/`CloneMethod::NewProfileNewPage` in
//! `threadbear_core::browser_data` names the same invariant. This module is
//! the live-tab check above the named-profile initializer, not a second
//! storage path.
//!
//! The profile identity and ownership checks stay in `NamedProfiles` and the
//! existing `ProfileHost`; this module only receives the already-resolved
//! conversation owner and target profile strings. It is pure so the refusals
//! can be tested without CEF, a window or a profile directory.
//!
//! Deliberately not part of this clone: an explicit cookie import. T3 Code's
//! `BrowserImport.ts` at `46c0db9b2753a4b3501c039be16ff0bac8d86000` is a
//! separate person-started operation: it selects a source browser/profile and
//! an existing/new target, reads only cookies, refuses a running source
//! browser and managed-policy/Keychain/Full Disk Access cases, and never
//! imports passwords. That path needs its own source reader and target
//! context; copying storage here would make the clone a hidden import.

use std::fmt;

/// The exact page and committed-load witness captured when the menu opens.
/// It uses the Browser's page and document IDs, load counter and address.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct SourceWitness {
    pub(crate) thread: String,
    pub(crate) tab: String,
    pub(crate) profile: Option<String>,
    pub(crate) page: u64,
    pub(crate) document: u64,
    pub(crate) loads: u32,
    pub(crate) address: String,
}

/// The live source read again in the final callback.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct LiveSource<'a> {
    pub(crate) tab: &'a str,
    pub(crate) profile: Option<&'a str>,
    pub(crate) page: u64,
    pub(crate) document: u64,
    pub(crate) loads: u32,
    pub(crate) address: &'a str,
    pub(crate) selected: bool,
    /// `threadbear_web::site(address).is_some()`, already checked by the parent.
    pub(crate) web: bool,
    pub(crate) loading: bool,
    pub(crate) browser_page: bool,
    pub(crate) closed: bool,
}

/// The destination named profile, already resolved for this conversation.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Target<'a> {
    pub(crate) profile: &'a str,
    pub(crate) owner: &'a str,
}

/// A valid clone: the captured URL and the distinct named profile that will
/// receive a fresh page.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct TabClonePlan {
    source_url: String,
    target_profile: String,
}

impl TabClonePlan {
    pub(crate) fn source_url(&self) -> &str {
        &self.source_url
    }

    pub(crate) fn target_profile(&self) -> &str {
        &self.target_profile
    }
}

/// Why a clone was refused. Every variant is a static reason; no URL, label
/// or profile data is included.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum CloneRefusal {
    OtherConversation,
    SelectionChanged,
    SourceChanged,
    StaleSource,
    SourceLoading,
    SourceProtected,
    SourceNotWeb,
    SameProfile,
    TargetUnsafe,
    OtherOwner,
    AtCapacity,
}

impl fmt::Display for CloneRefusal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::OtherConversation => {
                write!(f, "This menu belongs to another Browser conversation.")
            }
            Self::SelectionChanged => {
                write!(
                    f,
                    "The Browser switched away from the tab this menu was opened for."
                )
            }
            Self::SourceChanged => {
                write!(f, "The Browser page changed after this menu was opened.")
            }
            Self::StaleSource => write!(f, "That Browser tab is no longer open."),
            Self::SourceLoading => {
                write!(f, "Wait for this page to finish loading before cloning it.")
            }
            Self::SourceProtected => write!(f, "This page can't be cloned into a profile."),
            Self::SourceNotWeb => {
                write!(f, "Only a normal web page can be cloned into a profile.")
            }
            Self::SameProfile => write!(f, "Choose a different profile from this tab's profile."),
            Self::TargetUnsafe => write!(f, "That profile can't be used for a clone."),
            Self::OtherOwner => write!(f, "That profile belongs to another conversation."),
            Self::AtCapacity => write!(f, "The Browser tab limit has been reached."),
        }
    }
}

impl std::error::Error for CloneRefusal {}

/// A conservative address guard, matching the intent of
/// `browser_direct::web_url`: HTTP(S) only, an authority, and no userinfo.
/// The caller also checks `threadbear_web::site`, which is the authority on
/// which host may be browsed.
pub(crate) fn safe_web_address(address: &str) -> bool {
    let rest = match address
        .strip_prefix("https://")
        .or_else(|| address.strip_prefix("http://"))
    {
        Some(rest) => rest,
        None => return false,
    };
    let authority = match rest.split(['/', '?', '#']).next() {
        Some(authority) => authority,
        None => return false,
    };
    !authority.is_empty()
        && !authority.contains('@')
        && !address
            .chars()
            .any(|ch| ch.is_control() || ch.is_whitespace())
}

/// Decide one clone against the witness captured at menu creation. The live
/// read must still be the same selected tab, page, document, load counter and
/// address; a page that navigated, reloaded or closed is refused before the
/// new tab is allocated.
pub(crate) fn plan(
    witness: &SourceWitness,
    live: LiveSource<'_>,
    target: Target<'_>,
    conversation: &str,
    at_capacity: bool,
) -> Result<TabClonePlan, CloneRefusal> {
    if witness.thread != conversation {
        return Err(CloneRefusal::OtherConversation);
    }
    if !live.selected {
        return Err(CloneRefusal::SelectionChanged);
    }
    if live.closed || live.tab.is_empty() {
        return Err(CloneRefusal::StaleSource);
    }
    if live.tab != witness.tab {
        return Err(CloneRefusal::SelectionChanged);
    }
    if live.page != witness.page
        || live.document != witness.document
        || live.loads != witness.loads
        || live.address != witness.address
        || live.profile != witness.profile.as_deref()
    {
        return Err(CloneRefusal::SourceChanged);
    }
    if live.loading {
        return Err(CloneRefusal::SourceLoading);
    }
    if !live.browser_page {
        return Err(CloneRefusal::SourceProtected);
    }
    if live.address.is_empty() || !live.web || !safe_web_address(live.address) {
        return Err(CloneRefusal::SourceNotWeb);
    }
    if at_capacity {
        return Err(CloneRefusal::AtCapacity);
    }
    if target.profile.is_empty() || target.profile == "default" {
        return Err(CloneRefusal::TargetUnsafe);
    }
    if target.owner != conversation {
        return Err(CloneRefusal::OtherOwner);
    }
    if live.profile == Some(target.profile) {
        return Err(CloneRefusal::SameProfile);
    }
    Ok(TabClonePlan {
        source_url: live.address.to_owned(),
        target_profile: target.profile.to_owned(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn source_witness(address: &str) -> SourceWitness {
        SourceWitness {
            thread: "thread-a".to_owned(),
            tab: "tab-a".to_owned(),
            profile: None,
            page: 7,
            document: 8,
            loads: 12,
            address: address.to_owned(),
        }
    }

    fn live<'a>(witness: &'a SourceWitness) -> LiveSource<'a> {
        LiveSource {
            tab: &witness.tab,
            profile: witness.profile.as_deref(),
            page: witness.page,
            document: witness.document,
            loads: witness.loads,
            address: &witness.address,
            selected: true,
            web: true,
            loading: false,
            browser_page: true,
            closed: false,
        }
    }

    fn target<'a>(profile: &'a str) -> Target<'a> {
        Target {
            profile,
            owner: "thread-a",
        }
    }

    #[test]
    fn captures_the_live_url_and_distinct_target() {
        let witness = source_witness("https://example.com/a?b=1");
        let plan = plan(&witness, live(&witness), target("work"), "thread-a", false).unwrap();
        assert_eq!(plan.source_url(), "https://example.com/a?b=1");
        assert_eq!(plan.target_profile(), "work");
    }

    #[test]
    fn stale_witness_denies_a_changed_page_or_selection() {
        let witness = source_witness("https://example.com/");

        let mut changed = live(&witness);
        changed.loads += 1;
        assert_eq!(
            plan(&witness, changed, target("work"), "thread-a", false),
            Err(CloneRefusal::SourceChanged)
        );

        let mut changed = live(&witness);
        changed.address = "https://example.com/next";
        assert_eq!(
            plan(&witness, changed, target("work"), "thread-a", false),
            Err(CloneRefusal::SourceChanged)
        );

        let mut changed = live(&witness);
        changed.page += 1;
        assert_eq!(
            plan(&witness, changed, target("work"), "thread-a", false),
            Err(CloneRefusal::SourceChanged)
        );

        let mut changed = live(&witness);
        changed.document += 1;
        assert_eq!(
            plan(&witness, changed, target("work"), "thread-a", false),
            Err(CloneRefusal::SourceChanged)
        );

        let mut changed = live(&witness);
        changed.selected = false;
        assert_eq!(
            plan(&witness, changed, target("work"), "thread-a", false),
            Err(CloneRefusal::SelectionChanged)
        );

        let mut changed = live(&witness);
        changed.tab = "tab-b";
        assert_eq!(
            plan(&witness, changed, target("work"), "thread-a", false),
            Err(CloneRefusal::SelectionChanged)
        );
    }

    #[test]
    fn another_conversation_cannot_use_the_witness() {
        let witness = source_witness("https://example.com/");
        assert_eq!(
            plan(&witness, live(&witness), target("work"), "thread-b", false),
            Err(CloneRefusal::OtherConversation)
        );
    }

    #[test]
    fn closed_or_loading_source_is_refused() {
        let witness = source_witness("https://example.com/");

        let mut closed = live(&witness);
        closed.closed = true;
        assert_eq!(
            plan(&witness, closed, target("work"), "thread-a", false),
            Err(CloneRefusal::StaleSource)
        );

        let mut loading = live(&witness);
        loading.loading = true;
        assert_eq!(
            plan(&witness, loading, target("work"), "thread-a", false),
            Err(CloneRefusal::SourceLoading)
        );
    }

    #[test]
    fn protected_and_non_web_sources_are_refused() {
        let witness = source_witness("https://example.com/");

        let mut protected = live(&witness);
        protected.browser_page = false;
        assert_eq!(
            plan(&witness, protected, target("work"), "thread-a", false),
            Err(CloneRefusal::SourceProtected)
        );

        let mut not_web = live(&witness);
        not_web.web = false;
        assert_eq!(
            plan(&witness, not_web, target("work"), "thread-a", false),
            Err(CloneRefusal::SourceNotWeb)
        );

        for address in [
            "about:blank",
            "file:///tmp/page.html",
            "data:text/html,hello",
            "https://user@example.com/",
            "https://example.com/\nsecond",
        ] {
            let stale = source_witness(address);
            assert_eq!(
                plan(&stale, live(&stale), target("work"), "thread-a", false),
                Err(CloneRefusal::SourceNotWeb),
                "{address}"
            );
        }
    }

    #[test]
    fn same_profile_is_not_a_clone() {
        let witness = source_witness("https://example.com/");
        let mut same = witness.clone();
        same.profile = Some("work".to_owned());
        assert_eq!(
            plan(&same, live(&same), target("work"), "thread-a", false),
            Err(CloneRefusal::SameProfile)
        );
    }

    #[test]
    fn target_must_be_person_owned_and_usable() {
        let witness = source_witness("https://example.com/");
        assert_eq!(
            plan(
                &witness,
                live(&witness),
                target("default"),
                "thread-a",
                false
            ),
            Err(CloneRefusal::TargetUnsafe)
        );

        let mut other = target("work");
        other.owner = "thread-b";
        assert_eq!(
            plan(&witness, live(&witness), other, "thread-a", false),
            Err(CloneRefusal::OtherOwner)
        );
    }

    #[test]
    fn capacity_is_refused_before_a_tab_is_added() {
        let witness = source_witness("https://example.com/");
        assert_eq!(
            plan(&witness, live(&witness), target("work"), "thread-a", true),
            Err(CloneRefusal::AtCapacity)
        );
    }
}

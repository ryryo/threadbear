#![cfg(target_os = "macos")]

//! The named Browser profile controller for one app.
//!
//! This is the product-facing layer above `ProfileHost` and the owner-only
//! `browser_profile_catalog_file`. It owns no context of its own and introduces
//! no second catalog: [`NamedProfiles::ensure`] lazily creates the one
//! `ProfileHost` from the app's canonical profile root, loads the named profile
//! list and the per-conversation selections, and opens no CEF context until a
//! page is actually asked for.
//!
//! The controller keeps only app-minted [`ProfileId`]s, bounded
//! [`ProfileLabel`]s and [`OwnerId`]s. The conversation owner is the default
//! owner for a profile it creates. A profile is listed or selectable only when
//! it is a persistent custom profile owned by `app` or by that conversation.
//! The launcher and isolated profiles never appear in this list and are never
//! opened as a named profile. There is no path, storage id, cookie, credential
//! or plaintext state input here.
//!
//! Selections are persisted through the same owner-checked private-file path as
//! the catalog: one exact profile id per conversation. A failed write leaves the
//! old in-memory selection and catalog untouched; creating a profile saves the
//! prospective metadata before adding it to the catalog and restores the old
//! file if that add is refused.
//!
//! Restoring a saved reference verifies the id and owner against the same
//! catalog and issues a new [`NamedBinding`] generation. A page opened from a
//! binding receives a fresh `ProfileLease` instance from `ProfileHost`. An
//! unknown, foreign or isolated saved id is refused; it is never opened in the
//! default Browser context.
//!
//! A conversation may set one verified profile as its explicit default for
//! newly created tabs. The star on that entry and the profile menu's
//! "Use for new tabs" action both read the same selection file. No default is
//! global, guessed from the last tab or applied to an existing tab.
//!
//! Renaming changes only the bounded display label in the catalog and its
//! metadata file; the app-minted id, derived storage name and site data stay.
//!
//! Removing an unreferenced profile is the confirmed metadata-only cleanup.
//! It refuses a profile that is the conversation's default, selected by any
//! other conversation, held by a live Browser lease, owned by another
//! conversation, the launcher/default, isolated, unknown or app-owned. The
//! removal writes the next catalog first and removes the catalog entry second;
//! a refused catalog removal restores the previous metadata. The profile
//! directory and every cookie, site-storage entry and cache file stay on disk.
//!
//! Deleting that site data would need all of these, none of which this
//! controller can prove while CEF may still be running: no selection or lease;
//! no cached `RequestContext` (the last page must have been dropped and its
//! release completed); CEF's browser process must have closed its handles and
//! acknowledged the context release; the derived
//! [`StorageId::for_profile`](threadbear_core::browser_data::StorageId) path
//! must canonicalize to one directory directly under the checked root with no
//! symlink; and no other app instance may still have that cache path open.
//! Until those hold, the confirmed action is "Remove from profiles", and its
//! dialog says the site data stays on disk.
//!
//! The named page still waits for CEF's context readiness before making a
//! browser, keeps the tab control epoch checked, and forwards exactly the
//! tab's one file host through `PreparedPage::open`. Profile management
//! changes no page, lease, epoch or file host.
//!
//! Regular Browser tabs and temporary/isolated profiles stay in their existing
//! lifetime code. This module only supplies named-profile selection.
//!
//! The menu/default/delete split was checked against the pinned T3 Code and
//! Orca sources already named in `browser_profile_catalog_file` and
//! `browser_data`: T3's `browserProfile.ts` and `ServerBrowserContexts.ts`
//! `clearProfile` (commit `46c0db9b2753a4b3501c039be16ff0bac8d86000`),
//! and Orca's `browser-session-registry.ts` `deleteProfile`/ownership checks
//! (commit `1d0435cbba5ac4665fe71b2db2e3486fb2920005`, MIT). Threadbear keeps
//! its default per conversation instead of T3's global client setting, and
//! keeps site data instead of Orca's directory retirement, because neither
//! global defaulting nor live-CEF directory deletion is safe here.
//!
//! Parent wiring, all in `web_panels.rs`:
//! - add `pub(crate) mod named_profiles;`;
//! - keep one `NamedProfiles` beside the tab registry: `ensure_host` before the
//!   existing isolated path, and `ensure_named` before listing, creating or
//!   opening a named profile;
//! - use `host()` for the existing isolated `add_isolated`/`open_page` route so
//!   there is still one `ProfileHost` and a corrupt named file leaves temporary
//!   tabs working;
//! - make a named Browser page through `prepare_page_with_file_host` with the binding
//!   restored from a saved tab reference, await its `PreparedPage::ready`, then
//!   open it; ordinary Browser pages keep `PanelPage::open`;
//! - save `binding.profile().as_str()` in the durable tab record and restore it
//!   with `restore_reference`, refusing the tab when that returns an error;
//! - call `release_all()` after pages close and before CEF shutdown.

use std::collections::BTreeMap;
use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

#[cfg(test)]
use futures::channel::mpsc;
use threadbear_core::browser_data::{
    BrowserProfile, OwnerId, PersistentStorage, ProfileError, ProfileId, ProfileLabel, TabId,
};
use threadbear_core::browser_profile_catalog_file::{
    self, CatalogFileError, NamedProfile, NamedSelection,
};
use threadbear_web::{
    FileAttachmentHost, PreparedPage, ProfileHost, ProfileHostError, ProfileSelection,
};
#[cfg(test)]
use threadbear_web::{PanelEvent, PanelPage};

/// One named profile the conversation is allowed to see.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct NamedProfileEntry {
    id: ProfileId,
    label: ProfileLabel,
    owner: OwnerId,
}

#[allow(
    dead_code,
    reason = "the parent's named-profile selector reads this API; core state paths are tested"
)]
impl NamedProfileEntry {
    pub(crate) fn id(&self) -> &ProfileId {
        &self.id
    }

    pub(crate) fn label(&self) -> &ProfileLabel {
        &self.label
    }

    pub(crate) fn owner(&self) -> &OwnerId {
        &self.owner
    }
}

/// A reusable, generation-stamped reference to one named profile for one
/// conversation. It is passed to [`NamedProfiles::open_page`]; the host makes
/// the fresh profile lease when a tab opens.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct NamedBinding {
    owner: OwnerId,
    profile: ProfileId,
    generation: u64,
}

#[allow(
    dead_code,
    reason = "the parent's named-profile selector reads this API; core state paths are tested"
)]
impl NamedBinding {
    pub(crate) fn owner(&self) -> &OwnerId {
        &self.owner
    }

    pub(crate) fn profile(&self) -> &ProfileId {
        &self.profile
    }

    pub(crate) fn generation(&self) -> u64 {
        self.generation
    }

    pub(crate) fn selection(&self, tab: TabId) -> ProfileSelection {
        ProfileSelection::new(tab, self.owner.clone(), self.profile.clone())
    }
}

/// A saved conversation selection that could not be restored. It is reported
/// rather than replaced with the default Browser profile.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct NamedRestoreIssue {
    owner: OwnerId,
    profile: ProfileId,
    reason: NamedProfileError,
}

#[allow(
    dead_code,
    reason = "the parent's named-profile selector reads this API; core state paths are tested"
)]
impl NamedRestoreIssue {
    pub(crate) fn owner(&self) -> &OwnerId {
        &self.owner
    }

    pub(crate) fn profile(&self) -> &ProfileId {
        &self.profile
    }

    pub(crate) fn reason(&self) -> &NamedProfileError {
        &self.reason
    }
}

/// Why a named profile action was refused. No variant carries a path, label
/// contents, cookie or credential.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum NamedProfileError {
    NotInitialized,
    RootUnavailable,
    RootChanged,
    Host(ProfileHostError),
    Metadata(CatalogFileError),
    InvalidId(ProfileError),
    InvalidLabel(ProfileError),
    DefaultProfile,
    UnknownProfile,
    UnknownName,
    AmbiguousName,
    NotOwner,
    NotPermitted,
    NoSelection,
    WrongBinding,
    Referenced,
    RollbackFailed,
    GenerationExhausted,
}

impl fmt::Display for NamedProfileError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotInitialized => write!(f, "the named Browser profiles aren't ready"),
            Self::RootUnavailable => write!(f, "the Browser profile root isn't available"),
            Self::RootChanged => write!(f, "the Browser profile root changed"),
            Self::Host(error) => write!(f, "{error}"),
            Self::Metadata(error) => write!(f, "{error}"),
            Self::InvalidId(error) => write!(f, "the Browser profile id is invalid: {error:?}"),
            Self::InvalidLabel(error) => {
                write!(f, "the Browser profile name is invalid: {error:?}")
            }
            Self::DefaultProfile => write!(f, "the default Browser profile isn't a named profile"),
            Self::UnknownProfile => write!(f, "the named Browser profile isn't known"),
            Self::UnknownName => write!(f, "no named Browser profile has that exact name"),
            Self::AmbiguousName => write!(f, "more than one named Browser profile has that name"),
            Self::NotOwner => write!(f, "the named Browser profile belongs to another owner"),
            Self::NotPermitted => write!(f, "that profile isn't a named Browser profile"),
            Self::NoSelection => write!(f, "no named Browser profile is selected"),
            Self::WrongBinding => write!(
                f,
                "that named Browser profile binding is from another conversation"
            ),
            Self::Referenced => write!(f, "the named Browser profile is still referenced"),
            Self::RollbackFailed => {
                write!(f, "the named Browser profile change couldn't be undone")
            }
            Self::GenerationExhausted => {
                write!(f, "the named Browser profile generation is exhausted")
            }
        }
    }
}

impl std::error::Error for NamedProfileError {}

#[derive(Clone, Debug, PartialEq, Eq)]
enum NamedState {
    Unloaded,
    Ready,
    Failed(NamedProfileError),
}

/// The app's named Browser profile controller.
pub(crate) struct NamedProfiles {
    root: Option<PathBuf>,
    host: Option<ProfileHost>,
    named: NamedState,
    /// Every persisted selection, including one whose profile is currently
    /// unknown; it remains a reference and is never silently turned into the
    /// default.
    selections: BTreeMap<OwnerId, ProfileId>,
    /// Only selections verified against the current catalog.
    bindings: BTreeMap<OwnerId, NamedBinding>,
    issues: Vec<NamedRestoreIssue>,
    next_generation: u64,
}

impl Default for NamedProfiles {
    fn default() -> Self {
        Self::new()
    }
}

impl NamedProfiles {
    pub(crate) fn new() -> Self {
        Self {
            root: None,
            host: None,
            named: NamedState::Unloaded,
            selections: BTreeMap::new(),
            bindings: BTreeMap::new(),
            issues: Vec::new(),
            next_generation: 0,
        }
    }

    /// Creates only the one `ProfileHost`, without reading named metadata.
    /// Temporary/isolated contexts and ordinary Browser tabs can use this host
    /// even when the named metadata file is corrupt. Calling it again with the
    /// same canonical root is a no-op; another root is refused.
    pub(crate) fn ensure_host(&mut self, root: &Path) -> Result<(), NamedProfileError> {
        let root = std::fs::canonicalize(root).map_err(|_| NamedProfileError::RootUnavailable)?;
        if let Some(current) = &self.root {
            return if current == &root {
                Ok(())
            } else {
                Err(NamedProfileError::RootChanged)
            };
        }
        let host = ProfileHost::new(&root).map_err(NamedProfileError::Host)?;
        self.root = Some(root);
        self.host = Some(host);
        self.named = NamedState::Unloaded;
        Ok(())
    }

    /// Lazily creates the host and loads the named profile list and private
    /// conversation selections. No CEF context is opened. A corrupt named file
    /// leaves the host available for normal and temporary contexts and fails
    /// every named request until a fresh controller/restart.
    pub(crate) fn ensure_named(&mut self, root: &Path) -> Result<(), NamedProfileError> {
        self.ensure_host(root)?;
        match &self.named {
            NamedState::Ready => return Ok(()),
            NamedState::Failed(error) => return Err(error.clone()),
            NamedState::Unloaded => {}
        }
        let root = self.root.clone().ok_or(NamedProfileError::NotInitialized)?;
        let loaded = {
            let host = self.require_host()?;
            load_named(host, &root)
        };
        match loaded {
            Ok((selections, verified, issues)) => {
                let mut generation = self.next_generation;
                let mut bindings = BTreeMap::new();
                for (owner, profile) in verified {
                    generation = generation
                        .checked_add(1)
                        .ok_or(NamedProfileError::GenerationExhausted)?;
                    bindings.insert(
                        owner.clone(),
                        NamedBinding {
                            owner,
                            profile,
                            generation,
                        },
                    );
                }
                self.next_generation = generation;
                self.selections = selections;
                self.bindings = bindings;
                self.issues = issues;
                self.named = NamedState::Ready;
                Ok(())
            }
            Err(error) => {
                // Keep the selection map even when the named catalog can't be
                // read, so a conversation's explicit default is never silently
                // treated as "none" and opened in the normal context. The host
                // stays available for ordinary and temporary tabs.
                self.selections = browser_profile_catalog_file::load_selections(&root)
                    .map(|loaded| {
                        loaded
                            .into_iter()
                            .map(|selection| {
                                (selection.owner().clone(), selection.profile().clone())
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                self.bindings.clear();
                self.issues.clear();
                self.named = NamedState::Failed(error.clone());
                Err(error)
            }
        }
    }

    /// Loads both the host and the named metadata. The parent may use
    /// `ensure_host` alone for an isolated-only path.
    #[allow(
        dead_code,
        reason = "the parent's named-profile selector reads this API; core state paths are tested"
    )]
    pub(crate) fn ensure(&mut self, root: &Path) -> Result<(), NamedProfileError> {
        self.ensure_named(root)
    }

    #[allow(
        dead_code,
        reason = "the parent's named-profile selector reads this API; core state paths are tested"
    )]
    pub(crate) fn is_ready(&self) -> bool {
        matches!(self.named, NamedState::Ready)
    }

    /// The one host, for the parent's existing isolated-profile path. Named
    /// callers should use this controller's methods instead.
    pub(crate) fn host(&self) -> Option<&ProfileHost> {
        self.host.as_ref()
    }

    #[allow(
        dead_code,
        reason = "the parent's named-profile selector reads this API; core state paths are tested"
    )]
    pub(crate) fn issues(&self) -> &[NamedRestoreIssue] {
        &self.issues
    }

    /// Named persistent profiles owned by `app` or by this conversation, sorted
    /// by exact label and then by stable id.
    pub(crate) fn list(
        &self,
        conversation: &OwnerId,
    ) -> Result<Vec<NamedProfileEntry>, NamedProfileError> {
        let host = self.require_named()?;
        let mut entries = Vec::new();
        for profile in host.profiles() {
            if let Ok(entry) = verify(host, conversation, profile.id()) {
                entries.push(entry);
            }
        }
        entries.sort_by(|left, right| {
            left.label
                .as_str()
                .cmp(right.label.as_str())
                .then_with(|| left.id.cmp(&right.id))
        });
        Ok(entries)
    }

    /// Creates one named profile. `owner` defaults to the conversation; a
    /// different owner is refused unless it is the app owner. The metadata is
    /// written before the catalog changes, so a persistence failure leaves the
    /// catalog untouched.
    pub(crate) fn create(
        &mut self,
        conversation: &OwnerId,
        id: ProfileId,
        label: ProfileLabel,
        owner: Option<OwnerId>,
    ) -> Result<NamedProfileEntry, NamedProfileError> {
        let root = self.root.clone().ok_or(NamedProfileError::NotInitialized)?;
        let host = self.require_named()?;
        if id.is_default() {
            return Err(NamedProfileError::DefaultProfile);
        }
        let owner = match owner {
            Some(owner) if owner.is_app() || &owner == conversation => owner,
            Some(_) => return Err(NamedProfileError::NotOwner),
            None => conversation.clone(),
        };
        if host.profile(&id).is_some() {
            return Err(NamedProfileError::Host(ProfileHostError::Catalog(
                ProfileError::DuplicateProfile,
            )));
        }

        let old = named_from(host)?;
        let mut next = old.clone();
        next.push(NamedProfile::new(id.clone(), label.clone(), owner.clone()));
        browser_profile_catalog_file::save(&root, &next).map_err(NamedProfileError::Metadata)?;
        if let Err(error) = host.add_persistent(id.clone(), label.clone(), owner.clone()) {
            return match browser_profile_catalog_file::save(&root, &old) {
                Ok(()) => Err(NamedProfileError::Host(error)),
                Err(_) => Err(NamedProfileError::RollbackFailed),
            };
        }
        Ok(NamedProfileEntry { id, label, owner })
    }

    /// Creates a profile with an app-minted opaque id and an exact bounded
    /// display label. The conversation owns the new name.
    pub(crate) fn create_label(
        &mut self,
        conversation: &OwnerId,
        label: &str,
    ) -> Result<NamedProfileEntry, NamedProfileError> {
        let label = ProfileLabel::parse(label).map_err(NamedProfileError::InvalidLabel)?;
        let id = mint_profile_id()?;
        self.create(conversation, id, label, None)
    }

    /// Selects exactly this id for the conversation and persists it before the
    /// in-memory selection changes.
    pub(crate) fn select_id(
        &mut self,
        conversation: &OwnerId,
        profile: &ProfileId,
    ) -> Result<NamedBinding, NamedProfileError> {
        let entry = self.verify(conversation, profile)?;
        let root = self.root.clone().ok_or(NamedProfileError::NotInitialized)?;
        let mut next = self.selections.clone();
        next.insert(conversation.clone(), entry.id.clone());
        let generation = self.next_generation()?;
        save_selection_map(&root, &next)?;
        self.selections = next;
        let binding = NamedBinding {
            owner: conversation.clone(),
            profile: entry.id,
            generation,
        };
        self.bindings.insert(conversation.clone(), binding.clone());
        Ok(binding)
    }

    /// Makes `profile` the conversation's explicit default for newly created
    /// tabs. This is the same persisted selection `select_id` writes; there is
    /// no global default and no existing tab is changed.
    pub(crate) fn set_default(
        &mut self,
        conversation: &OwnerId,
        profile: &ProfileId,
    ) -> Result<NamedBinding, NamedProfileError> {
        self.select_id(conversation, profile)
    }

    /// Whether the conversation has any persisted default, including one whose
    /// profile can no longer be verified. A caller must not treat that as "no
    /// default" and open the normal context.
    pub(crate) fn has_default(&self, conversation: &OwnerId) -> bool {
        self.selections.contains_key(conversation)
    }

    /// The verified default for newly created tabs. `Ok(None)` means the
    /// conversation never chose one; an unverified saved id is an error.
    pub(crate) fn default_for(
        &self,
        conversation: &OwnerId,
    ) -> Result<Option<NamedBinding>, NamedProfileError> {
        if let Some(binding) = self.bindings.get(conversation) {
            return Ok(Some(binding.clone()));
        }
        if self.selections.contains_key(conversation) {
            return Err(self
                .issues
                .iter()
                .find(|issue| &issue.owner == conversation)
                .map(|issue| issue.reason.clone())
                .unwrap_or(NamedProfileError::UnknownProfile));
        }
        Ok(None)
    }

    /// Selects the one permitted profile whose display label is exactly
    /// `name`. No case folding or trimming is applied.
    #[allow(
        dead_code,
        reason = "the parent's named-profile selector reads this API; core state paths are tested"
    )]
    pub(crate) fn select_name(
        &mut self,
        conversation: &OwnerId,
        name: &str,
    ) -> Result<NamedBinding, NamedProfileError> {
        let matches: Vec<NamedProfileEntry> = self
            .list(conversation)?
            .into_iter()
            .filter(|entry| entry.label.as_str() == name)
            .collect();
        match matches.as_slice() {
            [] => Err(NamedProfileError::UnknownName),
            [entry] => self.select_id(conversation, entry.id()),
            _ => Err(NamedProfileError::AmbiguousName),
        }
    }

    /// Restores one saved named reference for a tab without changing the
    /// conversation's persisted selection. The returned binding has a new
    /// generation; the page will receive a new profile lease instance.
    pub(crate) fn restore_reference(
        &mut self,
        conversation: &OwnerId,
        saved: &str,
    ) -> Result<NamedBinding, NamedProfileError> {
        let profile = ProfileId::parse(saved).map_err(NamedProfileError::InvalidId)?;
        let entry = self.verify(conversation, &profile)?;
        let generation = self.next_generation()?;
        Ok(NamedBinding {
            owner: conversation.clone(),
            profile: entry.id,
            generation,
        })
    }

    /// A fresh reference to the built-in persistent default for a person's
    /// ordinary tab. It is not a named profile, is never listed or restored
    /// from agent input, and carries no saved metadata. The host still checks
    /// owner, lease and context readiness before opening a page.
    pub(crate) fn human_default_reference(
        &mut self,
        conversation: &OwnerId,
    ) -> Result<NamedBinding, NamedProfileError> {
        let generation = self.next_generation()?;
        Ok(NamedBinding {
            owner: conversation.clone(),
            profile: ProfileId::default_profile(),
            generation,
        })
    }

    #[allow(
        dead_code,
        reason = "the parent's named-profile selector reads this API; core state paths are tested"
    )]
    pub(crate) fn selected(&self, conversation: &OwnerId) -> Option<NamedBinding> {
        self.bindings.get(conversation).cloned()
    }

    /// Stops using a profile for newly created tabs. The persisted selection
    /// is removed first; a failed write leaves the old default in place. This
    /// changes no open tab.
    pub(crate) fn clear_default(
        &mut self,
        conversation: &OwnerId,
    ) -> Result<(), NamedProfileError> {
        let root = self.root.clone().ok_or(NamedProfileError::NotInitialized)?;
        if !self.selections.contains_key(conversation) {
            return Err(NamedProfileError::NoSelection);
        }
        let mut next = self.selections.clone();
        next.remove(conversation);
        save_selection_map(&root, &next)?;
        self.selections = next;
        self.bindings.remove(conversation);
        self.issues.retain(|issue| &issue.owner != conversation);
        Ok(())
    }

    /// Renames one named profile owned by this conversation. The id and its
    /// derived storage are unchanged. The metadata is written before the
    /// catalog changes; a refused catalog rename restores the previous file.
    pub(crate) fn rename(
        &mut self,
        conversation: &OwnerId,
        profile: &ProfileId,
        label: &str,
    ) -> Result<NamedProfileEntry, NamedProfileError> {
        let label = ProfileLabel::parse(label).map_err(NamedProfileError::InvalidLabel)?;
        let entry = self.verify(conversation, profile)?;
        if &entry.owner != conversation {
            return Err(NamedProfileError::NotOwner);
        }
        let root = self.root.clone().ok_or(NamedProfileError::NotInitialized)?;
        let host = self.require_named()?;
        let old = named_from(host)?;
        let mut next = old.clone();
        let mut found = false;
        for named in &mut next {
            if named.id() == profile {
                let id = named.id().clone();
                let owner = named.owner().clone();
                *named = NamedProfile::new(id, label.clone(), owner);
                found = true;
            }
        }
        if !found {
            return Err(NamedProfileError::UnknownProfile);
        }
        browser_profile_catalog_file::save(&root, &next).map_err(NamedProfileError::Metadata)?;
        if let Err(error) = host.rename_named(profile, &entry.owner, label.clone()) {
            return match browser_profile_catalog_file::save(&root, &old) {
                Ok(()) => Err(NamedProfileError::Host(error)),
                Err(_) => Err(NamedProfileError::RollbackFailed),
            };
        }
        Ok(NamedProfileEntry {
            id: entry.id,
            label,
            owner: entry.owner,
        })
    }

    /// Whether the confirmed metadata-only removal would be accepted. It
    /// refuses the launcher, isolated, app-owned and another conversation's
    /// profiles, a profile selected by any conversation, and a profile a live
    /// Browser lease still holds. The parent also checks its durable tab
    /// records, which this controller cannot see.
    pub(crate) fn removal_allowed(
        &self,
        conversation: &OwnerId,
        profile: &ProfileId,
    ) -> Result<(), NamedProfileError> {
        let entry = self.verify(conversation, profile)?;
        if &entry.owner != conversation {
            return Err(NamedProfileError::NotOwner);
        }
        if self.selections.values().any(|selected| selected == profile) {
            return Err(NamedProfileError::Referenced);
        }
        if self.require_host()?.profile_in_use(profile) {
            return Err(NamedProfileError::Referenced);
        }
        Ok(())
    }

    /// Confirmed cleanup: removes one unreferenced named profile's catalog and
    /// metadata entries. The site-data directory and every file in it stay.
    /// The next metadata is saved before the catalog changes; a refused catalog
    /// removal restores the previous file. Callers must also check their
    /// durable tab records first; see `removal_allowed`.
    pub(crate) fn remove(
        &mut self,
        conversation: &OwnerId,
        profile: &ProfileId,
    ) -> Result<(), NamedProfileError> {
        self.removal_allowed(conversation, profile)?;
        let root = self.root.clone().ok_or(NamedProfileError::NotInitialized)?;
        let host = self.require_named()?;
        let old = named_from(host)?;
        let next: Vec<NamedProfile> = old
            .iter()
            .filter(|named| named.id() != profile)
            .cloned()
            .collect();
        if next.len() == old.len() {
            return Err(NamedProfileError::UnknownProfile);
        }
        browser_profile_catalog_file::save(&root, &next).map_err(NamedProfileError::Metadata)?;
        if let Err(error) = host.remove_named(profile, conversation) {
            return match browser_profile_catalog_file::save(&root, &old) {
                Ok(()) => Err(NamedProfileError::Host(error)),
                Err(_) => Err(NamedProfileError::RollbackFailed),
            };
        }
        Ok(())
    }

    /// The same readiness reservation, carrying the tab's one file host to
    /// the later exact `PreparedPage::open`. No profile or context switches.
    pub(crate) fn prepare_page_with_file_host(
        &self,
        conversation: &OwnerId,
        binding: &NamedBinding,
        tab: TabId,
        file_host: Option<Arc<dyn FileAttachmentHost>>,
    ) -> Result<PreparedPage, NamedProfileError> {
        if &binding.owner != conversation {
            return Err(NamedProfileError::WrongBinding);
        }
        if !binding.profile.is_default() {
            self.verify(conversation, &binding.profile)?;
        }
        let host = self.require_host()?;
        host.prepare_page_with_file_host(binding.selection(tab), file_host)
            .map_err(NamedProfileError::Host)
    }

    /// Opens a Browser page for one binding with the existing `ProfileHost`.
    /// Only the controller's tests use this synchronous helper; production
    /// named opens go through `prepare_page_with_file_host` and await readiness first.
    #[cfg(test)]
    pub(crate) fn open_page(
        &self,
        conversation: &OwnerId,
        binding: &NamedBinding,
        tab: TabId,
        parent: *mut std::ffi::c_void,
        url: &str,
    ) -> Result<(PanelPage, mpsc::UnboundedReceiver<PanelEvent>), NamedProfileError> {
        if &binding.owner != conversation {
            return Err(NamedProfileError::WrongBinding);
        }
        if !binding.profile.is_default() {
            self.verify(conversation, &binding.profile)?;
        }
        let host = self.require_host()?;
        host.open_page(parent, url, binding.selection(tab))
            .map_err(NamedProfileError::Host)
    }

    /// Opens the selected profile for the conversation. No selection is an
    /// error, never the default Browser context.
    #[cfg(test)]
    pub(crate) fn open_selected(
        &self,
        conversation: &OwnerId,
        tab: TabId,
        parent: *mut std::ffi::c_void,
        url: &str,
    ) -> Result<(PanelPage, mpsc::UnboundedReceiver<PanelEvent>), NamedProfileError> {
        let binding = self
            .selected(conversation)
            .ok_or(NamedProfileError::NoSelection)?;
        self.open_page(conversation, &binding, tab, parent, url)
    }

    /// Drops every named/temporary context after pages close and before CEF
    /// shutdown. The parent still releases its other contexts as before.
    pub(crate) fn release_all(&self) -> usize {
        self.host.as_ref().map_or(0, ProfileHost::release_all)
    }

    fn verify(
        &self,
        conversation: &OwnerId,
        profile: &ProfileId,
    ) -> Result<NamedProfileEntry, NamedProfileError> {
        verify(self.require_named()?, conversation, profile)
    }

    fn require_host(&self) -> Result<&ProfileHost, NamedProfileError> {
        self.host.as_ref().ok_or(NamedProfileError::NotInitialized)
    }

    fn require_named(&self) -> Result<&ProfileHost, NamedProfileError> {
        match &self.named {
            NamedState::Ready => self.require_host(),
            NamedState::Failed(error) => Err(error.clone()),
            NamedState::Unloaded => Err(NamedProfileError::NotInitialized),
        }
    }

    fn next_generation(&mut self) -> Result<u64, NamedProfileError> {
        self.next_generation = self
            .next_generation
            .checked_add(1)
            .ok_or(NamedProfileError::GenerationExhausted)?;
        Ok(self.next_generation)
    }
}

fn mint_profile_id() -> Result<ProfileId, NamedProfileError> {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |duration| duration.as_nanos());
    let count = NEXT.fetch_add(1, Ordering::Relaxed);
    let raw = format!("profile-{nanos:x}-{count:x}-{:x}", std::process::id());
    ProfileId::parse(&raw).map_err(NamedProfileError::InvalidId)
}

fn load_named(
    host: &ProfileHost,
    root: &Path,
) -> Result<
    (
        BTreeMap<OwnerId, ProfileId>,
        Vec<(OwnerId, ProfileId)>,
        Vec<NamedRestoreIssue>,
    ),
    NamedProfileError,
> {
    host.load_named_profiles()
        .map_err(NamedProfileError::Host)?;
    let loaded =
        browser_profile_catalog_file::load_selections(root).map_err(NamedProfileError::Metadata)?;
    let mut selections = BTreeMap::new();
    for selection in loaded {
        selections.insert(selection.owner().clone(), selection.profile().clone());
    }
    let mut verified = Vec::new();
    let mut issues = Vec::new();
    for (owner, profile) in &selections {
        match verify(host, owner, profile) {
            Ok(entry) => verified.push((owner.clone(), entry.id)),
            Err(reason) => issues.push(NamedRestoreIssue {
                owner: owner.clone(),
                profile: profile.clone(),
                reason,
            }),
        }
    }
    Ok((selections, verified, issues))
}

fn verify(
    host: &ProfileHost,
    conversation: &OwnerId,
    profile: &ProfileId,
) -> Result<NamedProfileEntry, NamedProfileError> {
    let found = host
        .profile(profile)
        .ok_or(NamedProfileError::UnknownProfile)?;
    let BrowserProfile::Persistent(persistent) = &found else {
        return Err(NamedProfileError::NotPermitted);
    };
    match persistent.storage() {
        PersistentStorage::AppOwned(_) => {}
        PersistentStorage::Launcher => return Err(NamedProfileError::DefaultProfile),
    }
    let owner = host
        .profile_owner(profile)
        .ok_or(NamedProfileError::UnknownProfile)?;
    if !owner.is_app() && &owner != conversation {
        return Err(NamedProfileError::NotOwner);
    }
    Ok(NamedProfileEntry {
        id: profile.clone(),
        label: persistent.label().clone(),
        owner,
    })
}

fn named_from(host: &ProfileHost) -> Result<Vec<NamedProfile>, NamedProfileError> {
    let mut named = Vec::new();
    for profile in host.profiles() {
        let BrowserProfile::Persistent(persistent) = &profile else {
            continue;
        };
        if !matches!(persistent.storage(), PersistentStorage::AppOwned(_)) {
            continue;
        }
        let owner = host
            .profile_owner(profile.id())
            .ok_or(NamedProfileError::UnknownProfile)?;
        named.push(NamedProfile::new(
            profile.id().clone(),
            persistent.label().clone(),
            owner,
        ));
    }
    Ok(named)
}

fn save_selection_map(
    root: &Path,
    selections: &BTreeMap<OwnerId, ProfileId>,
) -> Result<(), NamedProfileError> {
    let selections: Vec<NamedSelection> = selections
        .iter()
        .map(|(owner, profile)| NamedSelection::new(owner.clone(), profile.clone()))
        .collect();
    browser_profile_catalog_file::save_selections(root, &selections)
        .map_err(NamedProfileError::Metadata)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};
    use threadbear_core::browser_data::{ProfileId, StorageId, TabId};

    fn profile(raw: &str) -> ProfileId {
        ProfileId::parse(raw).unwrap()
    }

    fn label(raw: &str) -> ProfileLabel {
        ProfileLabel::parse(raw).unwrap()
    }

    fn owner(raw: &str) -> OwnerId {
        OwnerId::parse(raw).unwrap()
    }

    fn tab(raw: &str) -> TabId {
        TabId::parse(raw).unwrap()
    }

    struct TempRoot(PathBuf);

    impl TempRoot {
        fn new(name: &str) -> Self {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let path = std::env::temp_dir().join(format!(
                "tb-named-profiles-{name}-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            let _ = std::fs::remove_dir_all(&path);
            std::fs::create_dir_all(&path).unwrap();
            let path = std::fs::canonicalize(&path).unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt as _;
                std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
            }
            Self(path)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempRoot {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn ready(root: &TempRoot) -> NamedProfiles {
        let mut controller = NamedProfiles::new();
        controller.ensure(root.path()).unwrap();
        controller
    }

    #[test]
    fn lazy_start_lists_only_permitted_profiles_sorted_by_label_and_id() {
        let root = TempRoot::new("list");
        let mut controller = ready(&root);
        let a = owner("thread-a");
        controller
            .create(&a, profile("zulu"), label("Zulu"), None)
            .unwrap();
        controller
            .create(&a, profile("alpha-2"), label("Alpha"), None)
            .unwrap();
        controller
            .create(&a, profile("alpha-1"), label("Alpha"), None)
            .unwrap();
        controller
            .create(&a, profile("shared"), label("Shared"), Some(OwnerId::app()))
            .unwrap();
        controller
            .create(
                &a,
                profile("other"),
                label("Other"),
                Some(owner("thread-b")),
            )
            .unwrap_err();
        controller
            .host()
            .unwrap()
            .add_isolated(
                profile("isolated"),
                label("Temporary"),
                a.clone(),
                tab("tab-a"),
            )
            .unwrap();

        let listed = controller.list(&a).unwrap();
        let ids: Vec<&str> = listed.iter().map(|entry| entry.id().as_str()).collect();
        assert_eq!(ids, vec!["alpha-1", "alpha-2", "shared", "zulu"]);
        assert_eq!(listed[0].label().as_str(), "Alpha");
        assert_eq!(listed[0].owner().as_str(), "thread-a");
        assert!(controller.is_ready());
        assert_eq!(controller.release_all(), 0);
        assert!(controller
            .list(&a)
            .unwrap()
            .iter()
            .all(|entry| entry.id().as_str() != "default"));
        assert!(controller
            .list(&a)
            .unwrap()
            .iter()
            .all(|entry| entry.id().as_str() != "isolated"));
        let b = owner("thread-b");
        assert!(controller
            .list(&b)
            .unwrap()
            .iter()
            .all(|entry| entry.id().as_str() != "other"));
    }

    #[test]
    fn created_profiles_have_app_ids_and_exact_labels() {
        let root = TempRoot::new("create-label");
        let mut controller = ready(&root);
        let a = owner("thread-a");
        let first = controller.create_label(&a, "Work notes").unwrap();
        let second = controller.create_label(&a, "Work notes").unwrap();
        assert!(first.id().as_str().starts_with("profile-"));
        assert_eq!(first.label().as_str(), "Work notes");
        assert_eq!(first.owner(), &a);
        assert_ne!(first.id(), second.id());
        assert!(controller
            .list(&a)
            .unwrap()
            .iter()
            .any(|entry| entry.id() == first.id()));
        assert_eq!(
            controller.create_label(&a, "").unwrap_err(),
            NamedProfileError::InvalidLabel(ProfileError::EmptyLabel)
        );
    }

    #[test]
    fn a_corrupt_named_file_keeps_the_temporary_host_ready() {
        let root = TempRoot::new("corrupt-named");
        threadbear_core::private_file::write(
            &root.path().join(browser_profile_catalog_file::FILE_NAME),
            b"not json",
        )
        .unwrap();
        let mut controller = NamedProfiles::new();
        controller.ensure_host(root.path()).unwrap();
        assert!(controller.host().is_some());
        let a = owner("thread-a");
        assert!(matches!(
            controller.ensure_named(root.path()),
            Err(NamedProfileError::Host(_))
        ));
        assert!(matches!(
            controller.list(&a),
            Err(NamedProfileError::Host(_))
        ));
        controller.ensure_host(root.path()).unwrap();
        controller
            .host()
            .unwrap()
            .add_isolated(profile("temporary"), label("Temporary"), a, tab("tab-a"))
            .unwrap();
        assert!(controller
            .host()
            .unwrap()
            .profile(&profile("temporary"))
            .is_some());
    }

    #[test]
    fn exact_id_and_name_selection_restore_with_new_generations() {
        let root = TempRoot::new("select");
        let mut controller = ready(&root);
        let a = owner("thread-a");
        controller
            .create(&a, profile("work"), label("Work"), None)
            .unwrap();
        controller
            .create(&a, profile("lab"), label("Lab"), None)
            .unwrap();
        let first = controller.select_name(&a, "Work").unwrap();
        assert_eq!(first.owner(), &a);
        assert_eq!(first.profile().as_str(), "work");
        assert_eq!(first.generation(), 1);
        assert_eq!(controller.selected(&a).unwrap().profile().as_str(), "work");
        assert_eq!(
            controller.select_name(&a, "work").unwrap_err(),
            NamedProfileError::UnknownName
        );
        let second = controller.select_id(&a, &profile("lab")).unwrap();
        assert!(second.generation() > first.generation());
        assert_eq!(controller.selected(&a).unwrap().profile().as_str(), "lab");

        drop(controller);
        let mut restored = ready(&root);
        let selected = restored.selected(&a).unwrap();
        assert_eq!(selected.profile().as_str(), "lab");
        assert!(selected.generation() > 0);
        assert!(restored.issues().is_empty());
        assert_eq!(
            restored.restore_reference(&a, "missing").unwrap_err(),
            NamedProfileError::UnknownProfile
        );
        assert!(restored.selected(&a).is_some());
        assert_eq!(
            restored.restore_reference(&a, "default").unwrap_err(),
            NamedProfileError::DefaultProfile
        );
        let b = owner("thread-b");
        assert!(matches!(
            restored.open_page(
                &b,
                &selected,
                tab("tab-a"),
                std::ptr::null_mut(),
                "about:blank",
            ),
            Err(NamedProfileError::WrongBinding)
        ));
        assert_eq!(
            NamedProfiles::new().list(&a).unwrap_err(),
            NamedProfileError::NotInitialized
        );
    }

    #[test]
    fn duplicate_names_are_ambiguous_and_unknown_selection_never_defaults() {
        let root = TempRoot::new("names");
        let mut controller = ready(&root);
        let a = owner("thread-a");
        controller
            .create(&a, profile("one"), label("Same"), None)
            .unwrap();
        controller
            .create(&a, profile("two"), label("Same"), None)
            .unwrap();
        assert_eq!(
            controller.select_name(&a, "Same").unwrap_err(),
            NamedProfileError::AmbiguousName
        );
        assert_eq!(
            controller.select_id(&a, &profile("missing")).unwrap_err(),
            NamedProfileError::UnknownProfile
        );
        assert!(controller.selected(&a).is_none());
        assert!(matches!(
            controller.open_selected(&a, tab("tab-a"), std::ptr::null_mut(), "about:blank",),
            Err(NamedProfileError::NoSelection)
        ));

        let mut unknown = NamedProfiles::new();
        let saved = NamedSelection::new(a.clone(), profile("missing"));
        browser_profile_catalog_file::save_selections(root.path(), &[saved]).unwrap();
        unknown.ensure(root.path()).unwrap();
        assert!(unknown.selected(&a).is_none());
        assert_eq!(unknown.issues().len(), 1);
        assert_eq!(unknown.issues()[0].owner(), &a);
        assert_eq!(unknown.issues()[0].profile(), &profile("missing"));
        assert_eq!(
            unknown.issues()[0].reason(),
            &NamedProfileError::UnknownProfile
        );
    }

    #[test]
    fn create_and_select_roll_back_when_persistence_fails() {
        let root = TempRoot::new("rollback");
        let mut controller = ready(&root);
        let a = owner("thread-a");
        controller
            .create(&a, profile("work"), label("Work"), None)
            .unwrap();
        controller
            .create(&a, profile("other"), label("Other"), None)
            .unwrap();
        let selected = controller.select_id(&a, &profile("work")).unwrap();

        // A synthetic failure: the metadata root disappears after the host
        // was made. The write fails before either in-memory change.
        std::fs::remove_dir_all(root.path()).unwrap();
        assert!(matches!(
            controller.create(&a, profile("new"), label("New"), None),
            Err(NamedProfileError::Metadata(_))
        ));
        assert!(controller
            .host()
            .unwrap()
            .profile(&profile("new"))
            .is_none());
        assert!(matches!(
            controller.select_id(&a, &profile("other")),
            Err(NamedProfileError::Metadata(_))
        ));
        assert_eq!(controller.selected(&a), Some(selected));
    }

    #[test]
    fn a_refused_catalog_add_restores_the_previous_metadata() {
        let root = TempRoot::new("add-rollback");
        let mut controller = ready(&root);
        let a = owner("thread-a");
        for index in 0..23 {
            controller
                .host()
                .unwrap()
                .add_isolated(
                    profile(&format!("iso-{index}")),
                    label("Temporary"),
                    a.clone(),
                    tab(&format!("tab-{index}")),
                )
                .unwrap();
        }
        assert!(matches!(
            controller.create(&a, profile("new"), label("New"), None),
            Err(NamedProfileError::Host(ProfileHostError::Catalog(
                ProfileError::ProfileLimit
            )))
        ));
        assert!(controller
            .host()
            .unwrap()
            .profile(&profile("new"))
            .is_none());
        assert!(browser_profile_catalog_file::load(root.path())
            .unwrap()
            .is_empty());
    }

    fn site_file(root: &TempRoot, profile: &ProfileId) -> PathBuf {
        let storage = StorageId::for_profile(profile);
        let dir = root.path().join(storage.as_str());
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("Cookies");
        std::fs::write(&file, b"site data stays").unwrap();
        file
    }

    #[test]
    fn rename_keeps_the_old_id_selection_and_site_directory() {
        let root = TempRoot::new("rename");
        let mut controller = ready(&root);
        let a = owner("thread-a");
        controller
            .create(&a, profile("work"), label("Work"), None)
            .unwrap();
        let site = site_file(&root, &profile("work"));
        controller.select_id(&a, &profile("work")).unwrap();
        let binding = controller.restore_reference(&a, "work").unwrap();
        let selection_before = std::fs::read(
            root.path()
                .join(browser_profile_catalog_file::SELECTION_FILE_NAME),
        )
        .unwrap();

        let renamed = controller
            .rename(&a, &profile("work"), "Work notes")
            .unwrap();
        assert_eq!(renamed.id().as_str(), "work");
        assert_eq!(renamed.label().as_str(), "Work notes");
        assert_eq!(
            controller
                .host()
                .unwrap()
                .profile(&profile("work"))
                .unwrap()
                .label()
                .as_str(),
            "Work notes"
        );
        assert_eq!(std::fs::read(&site).unwrap(), b"site data stays");
        assert_eq!(
            std::fs::read(
                root.path()
                    .join(browser_profile_catalog_file::SELECTION_FILE_NAME)
            )
            .unwrap(),
            selection_before
        );
        assert_eq!(
            controller.selected(&a).unwrap().profile(),
            binding.profile()
        );
        assert_eq!(
            browser_profile_catalog_file::load_selections(root.path()).unwrap()[0]
                .profile()
                .as_str(),
            "work"
        );
        let saved =
            std::fs::read_to_string(root.path().join(browser_profile_catalog_file::FILE_NAME))
                .unwrap();
        assert!(saved.contains("\"id\": \"work\""));
        assert!(saved.contains("\"label\": \"Work notes\""));

        drop(controller);
        let mut reopened = ready(&root);
        let listed = reopened.list(&a).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id().as_str(), "work");
        assert_eq!(listed[0].label().as_str(), "Work notes");
        assert_eq!(
            reopened
                .default_for(&a)
                .unwrap()
                .unwrap()
                .profile()
                .as_str(),
            "work"
        );
        assert_eq!(
            reopened
                .restore_reference(&a, "work")
                .unwrap()
                .profile()
                .as_str(),
            "work"
        );
        assert_eq!(std::fs::read(&site).unwrap(), b"site data stays");
        assert_eq!(
            reopened.rename(&a, &profile("work"), "").unwrap_err(),
            NamedProfileError::InvalidLabel(ProfileError::EmptyLabel)
        );
        assert_eq!(
            reopened
                .rename(&a, &profile("missing"), "Nope")
                .unwrap_err(),
            NamedProfileError::UnknownProfile
        );
    }

    #[test]
    fn default_is_explicit_persisted_and_clearable_by_exact_id() {
        let root = TempRoot::new("default");
        let mut controller = ready(&root);
        let a = owner("thread-a");
        controller
            .create(&a, profile("work"), label("Work"), None)
            .unwrap();
        controller
            .create(&a, profile("other"), label("Other"), None)
            .unwrap();
        assert!(!controller.has_default(&a));
        assert!(controller.default_for(&a).unwrap().is_none());

        let first = controller.set_default(&a, &profile("work")).unwrap();
        assert_eq!(first.profile().as_str(), "work");
        assert!(controller.has_default(&a));
        assert_eq!(
            controller
                .default_for(&a)
                .unwrap()
                .unwrap()
                .profile()
                .as_str(),
            "work"
        );
        assert_eq!(
            controller.default_for(&a).unwrap().unwrap().generation(),
            first.generation()
        );
        let saved = browser_profile_catalog_file::load_selections(root.path()).unwrap();
        assert_eq!(saved[0].owner().as_str(), "thread-a");
        assert_eq!(saved[0].profile().as_str(), "work");

        let second = controller.set_default(&a, &profile("other")).unwrap();
        assert!(second.generation() > first.generation());
        assert_eq!(
            browser_profile_catalog_file::load_selections(root.path()).unwrap()[0]
                .profile()
                .as_str(),
            "other"
        );

        controller.clear_default(&a).unwrap();
        assert!(!controller.has_default(&a));
        assert!(controller.default_for(&a).unwrap().is_none());
        assert!(controller.selected(&a).is_none());
        assert!(browser_profile_catalog_file::load_selections(root.path())
            .unwrap()
            .is_empty());
        assert_eq!(
            controller.clear_default(&a).unwrap_err(),
            NamedProfileError::NoSelection
        );
    }

    #[test]
    fn deletion_refuses_references_and_preserves_sites() {
        let root = TempRoot::new("delete");
        let mut controller = ready(&root);
        let a = owner("thread-a");
        controller
            .create(&a, profile("work"), label("Work"), None)
            .unwrap();
        controller
            .create(&a, profile("other"), label("Other"), None)
            .unwrap();
        let site = site_file(&root, &profile("work"));
        controller.set_default(&a, &profile("work")).unwrap();
        assert_eq!(
            controller.remove(&a, &profile("work")).unwrap_err(),
            NamedProfileError::Referenced
        );
        controller.clear_default(&a).unwrap();
        controller.remove(&a, &profile("work")).unwrap();
        assert!(controller
            .list(&a)
            .unwrap()
            .iter()
            .all(|entry| entry.id().as_str() != "work"));
        assert_eq!(std::fs::read(&site).unwrap(), b"site data stays");
        assert!(controller.default_for(&a).unwrap().is_none());
    }

    #[test]
    fn removal_refuses_references_ownership_and_temporary_profiles() {
        let root = TempRoot::new("remove-refusals");
        let mut controller = ready(&root);
        let a = owner("thread-a");
        let b = owner("thread-b");
        controller
            .create(&a, profile("work"), label("Work"), None)
            .unwrap();
        controller
            .create(&b, profile("foreign"), label("Foreign"), None)
            .unwrap();
        controller
            .create(&a, profile("shared"), label("Shared"), Some(OwnerId::app()))
            .unwrap();
        controller
            .host()
            .unwrap()
            .add_isolated(
                profile("temporary"),
                label("Temporary"),
                a.clone(),
                tab("tab-a"),
            )
            .unwrap();
        controller.set_default(&a, &profile("work")).unwrap();

        assert_eq!(
            controller.remove(&a, &profile("work")).unwrap_err(),
            NamedProfileError::Referenced
        );
        controller.clear_default(&a).unwrap();
        assert_eq!(
            controller.remove(&a, &profile("foreign")).unwrap_err(),
            NamedProfileError::NotOwner
        );
        assert_eq!(
            controller.remove(&a, &profile("shared")).unwrap_err(),
            NamedProfileError::NotOwner
        );
        assert_eq!(
            controller.remove(&a, &profile("temporary")).unwrap_err(),
            NamedProfileError::NotPermitted
        );
        assert_eq!(
            controller.remove(&a, &profile("default")).unwrap_err(),
            NamedProfileError::DefaultProfile
        );
        assert_eq!(
            controller.remove(&a, &profile("missing")).unwrap_err(),
            NamedProfileError::UnknownProfile
        );
        assert!(controller
            .list(&a)
            .unwrap()
            .iter()
            .any(|entry| entry.id().as_str() == "work"));
        assert!(controller
            .list(&a)
            .unwrap()
            .iter()
            .any(|entry| entry.id().as_str() == "shared"));
        assert!(!controller
            .list(&a)
            .unwrap()
            .iter()
            .any(|entry| entry.id().as_str() == "temporary"));
    }

    #[test]
    fn removal_keeps_other_metadata_selection_and_site_data() {
        let root = TempRoot::new("remove");
        let mut controller = ready(&root);
        let a = owner("thread-a");
        controller
            .create(&a, profile("work"), label("Work"), None)
            .unwrap();
        controller
            .create(&a, profile("other"), label("Other"), None)
            .unwrap();
        let site = site_file(&root, &profile("work"));
        controller.set_default(&a, &profile("other")).unwrap();
        let directory = site.parent().unwrap().to_path_buf();

        controller.remove(&a, &profile("work")).unwrap();
        assert!(controller
            .list(&a)
            .unwrap()
            .iter()
            .all(|entry| entry.id().as_str() != "work"));
        assert_eq!(
            controller
                .default_for(&a)
                .unwrap()
                .unwrap()
                .profile()
                .as_str(),
            "other"
        );
        assert!(browser_profile_catalog_file::load(root.path())
            .unwrap()
            .iter()
            .all(|named| named.id().as_str() != "work"));
        assert_eq!(
            browser_profile_catalog_file::load_selections(root.path()).unwrap()[0]
                .profile()
                .as_str(),
            "other"
        );
        assert!(directory.is_dir());
        assert_eq!(std::fs::read(&site).unwrap(), b"site data stays");

        drop(controller);
        let mut reopened = ready(&root);
        assert!(reopened
            .list(&a)
            .unwrap()
            .iter()
            .all(|entry| entry.id().as_str() != "work"));
        assert_eq!(
            reopened
                .default_for(&a)
                .unwrap()
                .unwrap()
                .profile()
                .as_str(),
            "other"
        );
        assert_eq!(
            reopened.restore_reference(&a, "work").unwrap_err(),
            NamedProfileError::UnknownProfile
        );
        assert_eq!(std::fs::read(&site).unwrap(), b"site data stays");
    }

    #[test]
    fn metadata_failure_leaves_rename_and_removal_unapplied() {
        let root = TempRoot::new("remove-metadata-failure");
        let mut controller = ready(&root);
        let a = owner("thread-a");
        controller
            .create(&a, profile("work"), label("Work"), None)
            .unwrap();
        let site = site_file(&root, &profile("work"));
        // The rename target is a directory, so the atomic replace fails after
        // the catalog has been proposed but before either change lands.
        std::fs::remove_file(root.path().join(browser_profile_catalog_file::FILE_NAME)).unwrap();
        std::fs::create_dir(root.path().join(browser_profile_catalog_file::FILE_NAME)).unwrap();
        assert!(matches!(
            controller.rename(&a, &profile("work"), "Renamed"),
            Err(NamedProfileError::Metadata(_))
        ));
        assert_eq!(
            controller
                .host()
                .unwrap()
                .profile(&profile("work"))
                .unwrap()
                .label()
                .as_str(),
            "Work"
        );
        assert!(matches!(
            controller.remove(&a, &profile("work")),
            Err(NamedProfileError::Metadata(_))
        ));
        assert!(controller
            .host()
            .unwrap()
            .profile(&profile("work"))
            .is_some());
        assert_eq!(std::fs::read(&site).unwrap(), b"site data stays");
    }

    #[test]
    fn a_corrupt_catalog_keeps_an_explicit_default_from_falling_back() {
        let root = TempRoot::new("corrupt-default");
        let a = owner("thread-a");
        browser_profile_catalog_file::save_selections(
            root.path(),
            &[NamedSelection::new(a.clone(), profile("work"))],
        )
        .unwrap();
        threadbear_core::private_file::write(
            &root.path().join(browser_profile_catalog_file::FILE_NAME),
            b"not json",
        )
        .unwrap();
        let mut controller = NamedProfiles::new();
        assert!(matches!(
            controller.ensure(root.path()),
            Err(NamedProfileError::Host(_))
        ));
        assert!(controller.host().is_some());
        assert!(controller.has_default(&a));
        assert_eq!(
            controller.default_for(&a).unwrap_err(),
            NamedProfileError::UnknownProfile
        );
        controller
            .host()
            .unwrap()
            .add_isolated(profile("temporary"), label("Temporary"), a, tab("tab-a"))
            .unwrap();
    }

    #[test]
    fn one_controller_root_and_no_cross_owner_write() {
        let one = TempRoot::new("root-one");
        let two = TempRoot::new("root-two");
        let mut controller = ready(&one);
        controller.ensure(one.path()).unwrap();
        assert_eq!(
            controller.ensure(two.path()).unwrap_err(),
            NamedProfileError::RootChanged
        );
        let a = owner("thread-a");
        assert_eq!(
            controller
                .create(
                    &a,
                    profile("foreign"),
                    label("Foreign"),
                    Some(owner("thread-b")),
                )
                .unwrap_err(),
            NamedProfileError::NotOwner
        );
        assert!(controller
            .host()
            .unwrap()
            .profile(&profile("foreign"))
            .is_none());
    }
}

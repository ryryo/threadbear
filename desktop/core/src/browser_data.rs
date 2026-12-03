//! Browser profiles and the data controls that act on them.
//!
//! This is the part of the embedded browser's profile/data boundary that has
//! no CEF, no filesystem and no secrets in it. The parent owns the current
//! `web_runtime::Layout` path, the CEF `RequestContext`, the UI and the real
//! credential store; this module only gives it typed identities and the
//! checks that keep those things apart:
//!
//! - The built-in default profile is never deleted or renamed by this module.
//!   On macOS its human Browser context uses one derived child of the
//!   canonical profile root; agent-created ordinary tabs keep their separate
//!   in-memory context outside this profile seam.
//! - Custom persistent profiles get a stable, app-owned [`StorageId`]. The
//!   parent joins it under its own profiles root; a client-supplied id is
//!   never a path.
//! - An isolated profile belongs to one tab and is meant to be temporary. It
//!   has no on-disk identity here.
//! - A profile can be deleted only when its owner asks, no tab is using it,
//!   and the result names only app-owned storage. The default is refused.
//! - A named profile's label can be renamed without changing its id or
//!   storage; removing its catalog entry is metadata-only and leaves every
//!   directory and site-data file alone.
//! - Data controls (cookies, site data, extra headers and passwords) are
//!   checked against one exact profile, one exact origin and one capability.
//!   There is no wildcard, no cross-host fallback and no plaintext value type.
//!   Passwords and header values cross this boundary as opaque handles that
//!   the parent's own vault resolves.
//!
//! The names and split follow T3 Code's `BrowserProfile` contract and
//! `ServerBrowserContexts` (commit 46c0db9b2753a4b3501c039be16ff0bac8d86000,
//! MIT), and Orca's profile/partition and cookie policy sources (commit
//! 1d0435cbba5ac4665fe71b2db2e3486fb2920005, MIT). The parts reused are the
//! id/name limits, the built-in default, the persistent/incognito split, the
//! path-safe profile directory encoding, exact-origin cookie matching, the
//! person-only cookie clear, and the password field-token/origin rules. The
//! T3 Code notice is `docs/third-party/t3-code-MIT.txt`; Orca's MIT licence is
//! at https://github.com/stablyai/orca/blob/1d0435cbba5ac4665fe71b2db2e3486fb2920005/LICENSE.
//! No source text is copied here.
//!
//! This module deliberately has no static registry. The parent owns one
//! [`ProfileCatalog`] and one [`HeaderRuleSet`] for the app, and drops the
//! header rules when the browser process restarts.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::net::{Ipv4Addr, Ipv6Addr};
use std::path::{Path, PathBuf};

/// The id of the one launcher profile. It is also the profile
/// `web_runtime::Layout::profile()` already points at.
pub const DEFAULT_PROFILE_ID: &str = "default";
/// T3 Code's id byte limit, kept for Threadbear's app-minted ids.
pub const MAX_PROFILE_ID_BYTES: usize = 64;
/// T3 Code's display-name limit.
pub const MAX_PROFILE_LABEL_BYTES: usize = 48;
/// A bound on profiles in one app, including the launcher profile.
pub const MAX_PROFILES: usize = 24;
/// A bound on live extra-header rules for one app.
pub const MAX_HEADER_RULES: usize = 64;
/// The prefix on every app-owned persistent profile directory.
const STORAGE_PREFIX: &str = "tb-browser-profile-v1-";
/// The owner recorded for the launcher profile and other app-owned profiles.
pub const APP_OWNER: &str = "app";

/// A profile id. It is a key, never a path: ids are restricted to a small
/// ASCII set and the storage name is derived separately. Threadbear mints
/// these itself, unlike T3 Code's client-reported ids, so a path separator
/// is refused rather than encoded.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct ProfileId(String);

impl ProfileId {
    pub fn parse(raw: &str) -> Result<Self, ProfileError> {
        if raw.is_empty() {
            return Err(ProfileError::EmptyId);
        }
        if raw != raw.trim() {
            return Err(ProfileError::InvalidId);
        }
        if raw.len() > MAX_PROFILE_ID_BYTES {
            return Err(ProfileError::IdTooLong);
        }
        if raw == "." || raw == ".." || !raw.bytes().all(is_id_byte) {
            return Err(ProfileError::InvalidId);
        }
        Ok(Self(raw.to_owned()))
    }

    /// The launcher's profile, the existing default.
    pub fn default_profile() -> Self {
        Self(DEFAULT_PROFILE_ID.to_owned())
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub fn is_default(&self) -> bool {
        self.0 == DEFAULT_PROFILE_ID
    }
}

fn is_id_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.')
}

/// A user-visible profile name. It is not used in a path or a key.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct ProfileLabel(String);

impl ProfileLabel {
    pub fn parse(raw: &str) -> Result<Self, ProfileError> {
        if raw.is_empty() {
            return Err(ProfileError::EmptyLabel);
        }
        if raw != raw.trim() {
            return Err(ProfileError::InvalidLabel);
        }
        if raw.len() > MAX_PROFILE_LABEL_BYTES {
            return Err(ProfileError::LabelTooLong);
        }
        if raw.chars().any(char::is_control) {
            return Err(ProfileError::InvalidLabel);
        }
        Ok(Self(raw.to_owned()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// Who owns a profile. `app` is the launcher and shared app profiles; a
/// thread/workspace id owns profiles it created.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct OwnerId(String);

impl OwnerId {
    pub fn parse(raw: &str) -> Result<Self, ProfileError> {
        if raw.is_empty() {
            return Err(ProfileError::EmptyOwner);
        }
        if raw != raw.trim() {
            return Err(ProfileError::InvalidOwner);
        }
        if raw.len() > 128 {
            return Err(ProfileError::OwnerTooLong);
        }
        if !raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':' | b'@'))
        {
            return Err(ProfileError::InvalidOwner);
        }
        Ok(Self(raw.to_owned()))
    }

    pub fn app() -> Self {
        Self(APP_OWNER.to_owned())
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub fn is_app(&self) -> bool {
        self.0 == APP_OWNER
    }
}

/// One live tab, as the tab registry already names it.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct TabId(String);

impl TabId {
    pub fn parse(raw: &str) -> Result<Self, ProfileError> {
        if raw.is_empty() {
            return Err(ProfileError::EmptyTab);
        }
        if raw != raw.trim() {
            return Err(ProfileError::InvalidTab);
        }
        if raw.len() > 128 {
            return Err(ProfileError::TabTooLong);
        }
        if !raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':' | b'~'))
        {
            return Err(ProfileError::InvalidTab);
        }
        Ok(Self(raw.to_owned()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// A document identity inside one tab. A field or file handle from an older
/// document is not the same target.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct DocumentId(String);

impl DocumentId {
    pub fn parse(raw: &str) -> Result<Self, ProfileError> {
        if raw.is_empty() {
            return Err(ProfileError::EmptyDocument);
        }
        if raw != raw.trim() || raw.len() > 128 {
            return Err(ProfileError::InvalidDocument);
        }
        if !raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':'))
        {
            return Err(ProfileError::InvalidDocument);
        }
        Ok(Self(raw.to_owned()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// A stable, app-owned directory name for a persistent profile. It is derived
/// from the profile id, never accepted as a path, and always a single ordinary
/// component. For the built-in default it names the human persistent context's
/// dedicated child of the canonical root, not the root itself.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct StorageId(String);

impl StorageId {
    pub fn for_profile(profile: &ProfileId) -> Self {
        Self(format!(
            "{STORAGE_PREFIX}{}",
            encode_component(profile.as_str())
        ))
    }

    /// Reads back a saved storage name. Only names this module could have
    /// minted are accepted, so a saved catalog cannot smuggle a path in.
    pub fn parse(raw: &str) -> Result<Self, ProfileError> {
        if raw != raw.trim() || raw.len() > 160 || !raw.starts_with(STORAGE_PREFIX) {
            return Err(ProfileError::InvalidStorage);
        }
        let suffix = &raw[STORAGE_PREFIX.len()..];
        if suffix.is_empty()
            || !suffix
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'%'))
        {
            return Err(ProfileError::InvalidStorage);
        }
        if suffix == "." || suffix == ".." {
            return Err(ProfileError::InvalidStorage);
        }
        Ok(Self(raw.to_owned()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    /// Joins this single component under the parent's own profiles root.
    /// No filesystem call is made here; the parent decides when to create or
    /// remove the directory.
    pub fn resolve_under(&self, root: &Path) -> PathBuf {
        root.join(self.as_str())
    }
}

fn encode_component(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for byte in raw.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.') {
            out.push(char::from(byte));
        } else {
            out.push('%');
            out.push(hex_digit(byte >> 4));
            out.push(hex_digit(byte & 0x0f));
        }
    }
    out
}

fn hex_digit(nibble: u8) -> char {
    char::from(b"0123456789ABCDEF"[usize::from(nibble & 0x0f)])
}

/// Where a persistent profile's data lives. `Launcher` is the existing
/// `Layout::profile()` path and is never deleted by this module.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PersistentStorage {
    Launcher,
    AppOwned(StorageId),
}

impl PersistentStorage {
    pub fn storage_id(&self) -> Option<&StorageId> {
        match self {
            Self::Launcher => None,
            Self::AppOwned(storage) => Some(storage),
        }
    }

    pub fn resolve_under(&self, root: &Path) -> Option<PathBuf> {
        self.storage_id().map(|storage| storage.resolve_under(root))
    }

    /// The path the parent hands to CEF's `RequestContextSettings.cache_path`.
    /// `launcher_profile` is the existing `web_runtime::Layout::profile()`
    /// path, so the default keeps its present storage; a custom profile stays
    /// under the parent's app-owned `profiles_root`.
    pub fn resolve_with(&self, launcher_profile: &Path, profiles_root: &Path) -> PathBuf {
        match self {
            Self::Launcher => launcher_profile.to_path_buf(),
            Self::AppOwned(storage) => storage.resolve_under(profiles_root),
        }
    }
}

/// A persistent profile: the launcher or a custom profile with app-owned
/// storage.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PersistentProfile {
    id: ProfileId,
    label: ProfileLabel,
    storage: PersistentStorage,
}

impl PersistentProfile {
    /// `default` keeps the launcher storage kind; its macOS human Browser
    /// context derives the same narrow storage name at the CEF seam. Every
    /// other id gets a new app-owned storage name.
    pub fn new(id: ProfileId, label: ProfileLabel) -> Self {
        let storage = if id.is_default() {
            PersistentStorage::Launcher
        } else {
            PersistentStorage::AppOwned(StorageId::for_profile(&id))
        };
        Self { id, label, storage }
    }

    pub fn launcher() -> Self {
        Self {
            id: ProfileId::default_profile(),
            label: ProfileLabel("Default".to_owned()),
            storage: PersistentStorage::Launcher,
        }
    }

    pub fn id(&self) -> &ProfileId {
        &self.id
    }

    pub fn label(&self) -> &ProfileLabel {
        &self.label
    }

    pub fn storage(&self) -> &PersistentStorage {
        &self.storage
    }

    /// The same profile with a new display label. The id and its derived
    /// storage name never change, so renaming touches no site data.
    pub fn with_label(&self, label: ProfileLabel) -> Self {
        Self {
            id: self.id.clone(),
            label,
            storage: self.storage.clone(),
        }
    }
}

/// An isolated profile. It belongs to one tab and has no persistent storage
/// identity. It is not restored after the tab closes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct IsolatedProfile {
    id: ProfileId,
    label: ProfileLabel,
    tab: TabId,
}

impl IsolatedProfile {
    pub fn new(id: ProfileId, label: ProfileLabel, tab: TabId) -> Self {
        Self { id, label, tab }
    }

    pub fn id(&self) -> &ProfileId {
        &self.id
    }

    pub fn label(&self) -> &ProfileLabel {
        &self.label
    }

    pub fn tab(&self) -> &TabId {
        &self.tab
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProfileKind {
    Persistent,
    Isolated,
}

/// A profile and its lifetime, before the catalog adds ownership.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum BrowserProfile {
    Persistent(PersistentProfile),
    Isolated(IsolatedProfile),
}

impl BrowserProfile {
    pub fn id(&self) -> &ProfileId {
        match self {
            Self::Persistent(profile) => profile.id(),
            Self::Isolated(profile) => profile.id(),
        }
    }

    pub fn label(&self) -> &ProfileLabel {
        match self {
            Self::Persistent(profile) => profile.label(),
            Self::Isolated(profile) => profile.label(),
        }
    }

    pub fn kind(&self) -> ProfileKind {
        match self {
            Self::Persistent(_) => ProfileKind::Persistent,
            Self::Isolated(_) => ProfileKind::Isolated,
        }
    }

    pub fn storage(&self) -> Option<&PersistentStorage> {
        match self {
            Self::Persistent(profile) => Some(profile.storage()),
            Self::Isolated(_) => None,
        }
    }

    pub fn isolated_tab(&self) -> Option<&TabId> {
        match self {
            Self::Persistent(_) => None,
            Self::Isolated(profile) => Some(profile.tab()),
        }
    }
}

/// A monotonically increasing binding generation. A tab that switches
/// profiles gets a new one, so a target from before the switch is stale.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct ProfileInstance(u64);

impl ProfileInstance {
    pub fn get(self) -> u64 {
        self.0
    }
}

/// An exact tab/profile binding. Data controls can carry one so a target
/// from another tab or from before a profile switch is refused.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProfileLease {
    tab: TabId,
    owner: OwnerId,
    profile: ProfileId,
    instance: ProfileInstance,
}

impl ProfileLease {
    pub fn tab(&self) -> &TabId {
        &self.tab
    }

    pub fn owner(&self) -> &OwnerId {
        &self.owner
    }

    pub fn profile(&self) -> &ProfileId {
        &self.profile
    }

    pub fn instance(&self) -> ProfileInstance {
        self.instance
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Actor {
    Person,
    Agent,
    App,
}

/// The result of asking whether a profile may be deleted. The parent still
/// performs the deletion and must remove only the named app-owned directory.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DeleteDecision {
    Allowed {
        profile: ProfileId,
        storage: DeleteStorage,
    },
    Denied {
        profile: ProfileId,
        reason: DeleteRefusal,
    },
}

impl DeleteDecision {
    pub fn is_allowed(&self) -> bool {
        matches!(self, Self::Allowed { .. })
    }
}

/// What a successful delete would remove. `MemoryOnly` is an isolated
/// profile: closing its contexts is all there is. `AppOwned` is one directory
/// under the parent's profiles root, never a client-supplied path.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DeleteStorage {
    MemoryOnly,
    AppOwned(StorageId),
}

impl DeleteStorage {
    pub fn storage_id(&self) -> Option<&StorageId> {
        match self {
            Self::MemoryOnly => None,
            Self::AppOwned(storage) => Some(storage),
        }
    }

    /// The only directory a delete may remove: one app-owned component under
    /// the parent's profiles root. `MemoryOnly` returns `None`.
    pub fn resolve_under(&self, profiles_root: &Path) -> Option<PathBuf> {
        self.storage_id()
            .map(|storage| storage.resolve_under(profiles_root))
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DeleteRefusal {
    UnknownProfile,
    LauncherProfile,
    NotOwner,
    InUse { tabs: Vec<TabId> },
    PersistentNeedsPerson,
}

/// The result of a planned clone. It is only a plan: the parent creates the
/// new profile, and the source page is never moved into it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ClonePlan {
    source: ProfileId,
    target: PersistentProfile,
    method: CloneMethod,
}

impl ClonePlan {
    pub fn source(&self) -> &ProfileId {
        &self.source
    }

    pub fn target(&self) -> &PersistentProfile {
        &self.target
    }

    pub fn method(&self) -> CloneMethod {
        self.method
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CloneMethod {
    /// A new profile and a new page; the live source page stays where it is.
    NewProfileNewPage,
}

/// The app's profile catalog. This is a value owned by the parent, not a
/// global: there is exactly one place that knows which profiles and tab
/// bindings exist.
#[derive(Clone, Debug)]
pub struct ProfileCatalog {
    profiles: BTreeMap<ProfileId, BrowserProfile>,
    owners: BTreeMap<ProfileId, OwnerId>,
    tabs: BTreeMap<TabId, ProfileLease>,
    next_instance: u64,
}

impl Default for ProfileCatalog {
    fn default() -> Self {
        Self::new()
    }
}

impl ProfileCatalog {
    /// A catalog with the existing launcher profile as the default. This does
    /// not create a directory; it points the parent at `Layout::profile()`.
    pub fn new() -> Self {
        let launcher = BrowserProfile::Persistent(PersistentProfile::launcher());
        let id = launcher.id().clone();
        let mut profiles = BTreeMap::new();
        profiles.insert(id.clone(), launcher);
        let mut owners = BTreeMap::new();
        owners.insert(id, OwnerId::app());
        Self {
            profiles,
            owners,
            tabs: BTreeMap::new(),
            next_instance: 1,
        }
    }

    pub fn len(&self) -> usize {
        self.profiles.len()
    }

    pub fn is_empty(&self) -> bool {
        self.profiles.is_empty()
    }

    #[expect(
        clippy::expect_used,
        reason = "the catalog inserts the launcher profile and never removes it"
    )]
    pub fn default_profile(&self) -> &BrowserProfile {
        self.profiles
            .get(&ProfileId::default_profile())
            .expect("the catalog always keeps the launcher profile")
    }

    pub fn profile(&self, id: &ProfileId) -> Option<&BrowserProfile> {
        self.profiles.get(id)
    }

    pub fn profile_owner(&self, id: &ProfileId) -> Option<&OwnerId> {
        self.owners.get(id)
    }

    pub fn profiles(&self) -> impl Iterator<Item = &BrowserProfile> {
        self.profiles.values()
    }

    pub fn add_persistent(
        &mut self,
        id: ProfileId,
        label: ProfileLabel,
        owner: OwnerId,
    ) -> Result<(), ProfileError> {
        if id.is_default() {
            return Err(ProfileError::LauncherProfile);
        }
        self.check_new(&id)?;
        let profile = BrowserProfile::Persistent(PersistentProfile::new(id.clone(), label));
        self.profiles.insert(id.clone(), profile);
        self.owners.insert(id, owner);
        Ok(())
    }

    /// Renames one named persistent profile owned by `requester`. The default,
    /// isolated profiles and another owner's profile are refused. The id and
    /// derived storage stay exactly as they were, so no path or site data
    /// changes.
    pub fn rename_named(
        &mut self,
        id: &ProfileId,
        requester: &OwnerId,
        label: ProfileLabel,
    ) -> Result<(), ProfileError> {
        if id.is_default() {
            return Err(ProfileError::LauncherProfile);
        }
        if self.owners.get(id) != Some(requester) {
            return Err(ProfileError::NotOwner);
        }
        let Some(BrowserProfile::Persistent(profile)) = self.profiles.get(id).cloned() else {
            return Err(ProfileError::UnknownProfile);
        };
        if matches!(profile.storage(), PersistentStorage::Launcher) {
            return Err(ProfileError::LauncherProfile);
        }
        self.profiles.insert(
            id.clone(),
            BrowserProfile::Persistent(profile.with_label(label)),
        );
        Ok(())
    }

    /// Removes one named persistent profile's catalog entry, and nothing else.
    /// The requester must own it, no tab may still hold its lease, and the
    /// default/isolated profiles are refused. This module has no site-data
    /// deletion path: the caller keeps the directory and its storage id
    /// derivation is never reused for another profile.
    pub fn remove_named(
        &mut self,
        id: &ProfileId,
        requester: &OwnerId,
    ) -> Result<(), ProfileError> {
        if id.is_default() {
            return Err(ProfileError::LauncherProfile);
        }
        if self.owners.get(id) != Some(requester) {
            return Err(ProfileError::NotOwner);
        }
        if !self.tabs_using(id).is_empty() {
            return Err(ProfileError::ProfileInUse);
        }
        let Some(BrowserProfile::Persistent(profile)) = self.profiles.get(id).cloned() else {
            return Err(ProfileError::UnknownProfile);
        };
        if matches!(profile.storage(), PersistentStorage::Launcher) {
            return Err(ProfileError::LauncherProfile);
        }
        self.profiles.remove(id);
        self.owners.remove(id);
        Ok(())
    }

    pub fn add_isolated(
        &mut self,
        id: ProfileId,
        label: ProfileLabel,
        owner: OwnerId,
        tab: TabId,
    ) -> Result<(), ProfileError> {
        if id.is_default() {
            return Err(ProfileError::LauncherProfile);
        }
        self.check_new(&id)?;
        let profile = BrowserProfile::Isolated(IsolatedProfile::new(id.clone(), label, tab));
        self.profiles.insert(id.clone(), profile);
        self.owners.insert(id, owner);
        Ok(())
    }

    fn check_new(&self, id: &ProfileId) -> Result<(), ProfileError> {
        if self.profiles.contains_key(id) {
            return Err(ProfileError::DuplicateProfile);
        }
        if self.profiles.len() >= MAX_PROFILES {
            return Err(ProfileError::ProfileLimit);
        }
        Ok(())
    }

    /// Binds a tab to a profile. An isolated profile only admits its own tab.
    pub fn assign_tab(
        &mut self,
        tab: TabId,
        owner: OwnerId,
        profile: &ProfileId,
    ) -> Result<ProfileLease, ProfileError> {
        if self.tabs.contains_key(&tab) {
            return Err(ProfileError::TabAlreadyAssigned);
        }
        let found = self
            .profiles
            .get(profile)
            .ok_or(ProfileError::UnknownProfile)?;
        if found.isolated_tab().is_some_and(|only| only != &tab) {
            return Err(ProfileError::IsolatedProfileTabMismatch);
        }
        if !self.can_use(profile, &owner) {
            return Err(ProfileError::NotOwner);
        }
        let lease = self.new_lease(tab.clone(), owner, profile.clone());
        self.tabs.insert(tab, lease.clone());
        Ok(lease)
    }

    /// Moves a tab to another profile. The old lease and every target tied to
    /// it become stale.
    pub fn switch_tab(
        &mut self,
        tab: &TabId,
        profile: &ProfileId,
    ) -> Result<ProfileLease, ProfileError> {
        let current = self.tabs.get(tab).ok_or(ProfileError::UnknownTab)?;
        let found = self
            .profiles
            .get(profile)
            .ok_or(ProfileError::UnknownProfile)?;
        if found.isolated_tab().is_some_and(|only| only != tab) {
            return Err(ProfileError::IsolatedProfileTabMismatch);
        }
        if !self.can_use(profile, current.owner()) {
            return Err(ProfileError::NotOwner);
        }
        let lease = self.new_lease(tab.clone(), current.owner().clone(), profile.clone());
        self.tabs.insert(tab.clone(), lease.clone());
        Ok(lease)
    }

    fn can_use(&self, profile: &ProfileId, owner: &OwnerId) -> bool {
        self.owners
            .get(profile)
            .is_some_and(|profile_owner| profile_owner.is_app() || profile_owner == owner)
    }

    fn new_lease(&mut self, tab: TabId, owner: OwnerId, profile: ProfileId) -> ProfileLease {
        let instance = ProfileInstance(self.next_instance);
        self.next_instance = self.next_instance.saturating_add(1);
        ProfileLease {
            tab,
            owner,
            profile,
            instance,
        }
    }

    pub fn release_tab(&mut self, tab: &TabId) -> bool {
        self.tabs.remove(tab).is_some()
    }

    /// Retire a temporary profile after its only tab releases the context.
    pub fn retire_isolated(&mut self, profile: &ProfileId, owner: &OwnerId, tab: &TabId) {
        if self.owners.get(profile) == Some(owner)
            && !self.tabs.contains_key(tab)
            && self
                .profiles
                .get(profile)
                .and_then(BrowserProfile::isolated_tab)
                == Some(tab)
        {
            self.owners.remove(profile);
            self.profiles.remove(profile);
        }
    }

    pub fn lease_for(&self, tab: &TabId) -> Option<&ProfileLease> {
        self.tabs.get(tab)
    }

    /// Whether this lease is still the tab's current binding.
    pub fn lease_is_current(&self, lease: &ProfileLease) -> bool {
        self.tabs.get(&lease.tab) == Some(lease)
    }

    /// Whether a password field from this tab still belongs to its current
    /// profile binding and generation.
    pub fn field_is_current(&self, field: &PasswordFieldRef) -> bool {
        self.tabs
            .get(field.tab())
            .is_some_and(|lease| lease.profile == field.profile && lease.instance == field.instance)
    }

    pub fn tabs_using(&self, profile: &ProfileId) -> Vec<TabId> {
        self.tabs
            .values()
            .filter(|lease| &lease.profile == profile)
            .map(|lease| lease.tab.clone())
            .collect()
    }

    /// Whether this lease is the profile's only live binding, so a reset
    /// cannot overlap another tab in the same profile. The launcher and any
    /// shared context are always refused. An isolated profile is exclusive
    /// to its one tab; a persistent profile is accepted only when it has
    /// app-owned storage, the lease's owner may use it, and exactly this tab
    /// is bound to it.
    pub fn exclusive_binding(&self, lease: &ProfileLease) -> bool {
        if !self.lease_is_current(lease) {
            return false;
        }
        let Some(profile) = self.profiles.get(lease.profile()) else {
            return false;
        };
        if profile.id().is_default() {
            return false;
        }
        if !self.can_use(lease.profile(), lease.owner()) {
            return false;
        }
        match profile.kind() {
            ProfileKind::Isolated => profile.isolated_tab() == Some(lease.tab()),
            ProfileKind::Persistent => {
                if !matches!(profile.storage(), Some(PersistentStorage::AppOwned(_))) {
                    return false;
                }
                let tabs = self.tabs_using(lease.profile());
                tabs.len() == 1 && tabs.first() == Some(lease.tab())
            }
        }
    }

    /// Decides a delete. A profile in use is never deleted, even by its owner:
    /// the parent closes the tab first, then asks again. The launcher profile
    /// is never deleted. An agent may remove its own isolated profile, but not
    /// a persistent one. This is stricter than T3's `clearProfile` test, which
    /// leaves an agent's context alive after the profile directory is removed.
    pub fn plan_delete(
        &self,
        profile: &ProfileId,
        requester: &OwnerId,
        actor: Actor,
    ) -> DeleteDecision {
        let Some(found) = self.profiles.get(profile) else {
            return self.deny(profile, DeleteRefusal::UnknownProfile);
        };
        if profile.is_default() {
            return self.deny(profile, DeleteRefusal::LauncherProfile);
        }
        if self.owners.get(profile) != Some(requester) {
            return self.deny(profile, DeleteRefusal::NotOwner);
        }
        if actor == Actor::Agent && requester.is_app() {
            return self.deny(profile, DeleteRefusal::NotOwner);
        }
        let tabs = self.tabs_using(profile);
        if !tabs.is_empty() {
            return self.deny(profile, DeleteRefusal::InUse { tabs });
        }
        match found {
            BrowserProfile::Persistent(persistent) => {
                if actor == Actor::Agent {
                    return self.deny(profile, DeleteRefusal::PersistentNeedsPerson);
                }
                match persistent.storage() {
                    PersistentStorage::Launcher => {
                        self.deny(profile, DeleteRefusal::LauncherProfile)
                    }
                    PersistentStorage::AppOwned(storage) => DeleteDecision::Allowed {
                        profile: profile.clone(),
                        storage: DeleteStorage::AppOwned(storage.clone()),
                    },
                }
            }
            BrowserProfile::Isolated(_) => DeleteDecision::Allowed {
                profile: profile.clone(),
                storage: DeleteStorage::MemoryOnly,
            },
        }
    }

    fn deny(&self, profile: &ProfileId, reason: DeleteRefusal) -> DeleteDecision {
        DeleteDecision::Denied {
            profile: profile.clone(),
            reason,
        }
    }

    /// Plans a clone to a new persistent profile. The source must already be
    /// persistent; the plan never moves a live page or reuses the source
    /// storage.
    pub fn plan_clone(
        &self,
        source: &ProfileId,
        target_id: ProfileId,
        label: ProfileLabel,
        consent: ImportConsent,
    ) -> Result<ClonePlan, ProfileError> {
        if consent != ImportConsent::Person {
            return Err(ProfileError::NeedsPerson);
        }
        if target_id.is_default() {
            return Err(ProfileError::LauncherProfile);
        }
        let source_profile = self
            .profiles
            .get(source)
            .ok_or(ProfileError::UnknownProfile)?;
        if source_profile.kind() != ProfileKind::Persistent {
            return Err(ProfileError::SourceMustBePersistent);
        }
        self.check_new(&target_id)?;
        Ok(ClonePlan {
            source: source.clone(),
            target: PersistentProfile::new(target_id, label),
            method: CloneMethod::NewProfileNewPage,
        })
    }
}

/// A parse or catalog error. Messages are for the parent's log, not for a
/// page, and contain no profile data.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProfileError {
    EmptyId,
    IdTooLong,
    InvalidId,
    EmptyLabel,
    LabelTooLong,
    InvalidLabel,
    EmptyOwner,
    OwnerTooLong,
    InvalidOwner,
    EmptyTab,
    TabTooLong,
    InvalidTab,
    EmptyDocument,
    InvalidDocument,
    InvalidStorage,
    InvalidToken,
    InvalidSource,
    EmptySourceProfile,
    InvalidSourceProfile,
    LauncherProfile,
    DuplicateProfile,
    ProfileLimit,
    UnknownProfile,
    UnknownTab,
    TabAlreadyAssigned,
    ProfileInUse,
    IsolatedProfileTabMismatch,
    NotOwner,
    NeedsPerson,
    SourceMustBePersistent,
    TargetMustBePersistent,
    TooManySkippedDomains,
}

// Conditions the parent still has to satisfy with the real CEF build
// (cef 156.7.0+156.0.31, the build desktop/web loads):
//
// ENV-02: CEF gives a `RequestContextSettings.cache_path` and a
// `RequestContext`, but no clone operation. A clone must be a new context
// with a new app-owned path plus a person-started cookie import; moving a
// live page or copying a profile directory while Chromium has it open is not
// a clone. This module only plans it. The parent still applies the managed
// policy, keychain/Full Disk Access and browser-running refusals T3's
// BrowserImport.test.ts covers; this plan does not claim them.
//
// SEC-06: CEF has no password manager and no OS credential API. The parent
// must keep passwords in the OS store, resolve `SecretRef` only there, and
// check the field token's document and origin before a fill. No password
// value crosses this module.
//
// DAT-01: `RequestContext::cookie_manager()` is per context, and
// `CookieManager::visit_url_cookies(url, ...)` / `delete_cookies(url, name)`
// are the exact-URL operations. `visit_all_cookies` is profile-wide, so it
// must not be exposed as a general read.
//
// DAT-02: CEF 156's public `RequestContext` API has `clear_http_cache()` but
// no clear-storage/site-data call. A person's reset therefore uses the page's
// own fixed DevTools command `Storage.clearDataForOrigin` with the exact
// origin and fixed storage types. That is origin-scoped within the page's
// RequestContext; it is not a per-origin HTTP cache clear. Chromium 156's
// `StoragePartitionImpl::DataDeletionHelper::ClearData` calls
// `DeleteLocalStorage` and `ClearSessionStorage` for the `local_storage` mask;
// no HTTP cache mask exists there. The plan and witness below still need the
// signed isolated-profile test described after these notes before the product
// path is called verified.
//
// DAT-03: a CEF `ResourceRequestHandler::on_before_resource_load` can call
// `Request::set_header_by_name`, so per-profile/per-origin rules are possible.
// The rule table is not serialized; it must be dropped on restart.
//
// These are implementation conditions, not verified behaviour. A real
// isolated signed-profile test must use separate CEF contexts with separate
// cache paths, set a cookie/localStorage value in profile A, verify profile B
// and another origin cannot read it, clear only the exact origin/profile,
// restart the signed app, and verify A's chosen persistence and B's absence.
// Mock metadata or geometry alone cannot establish any of that.

/// An HTTP(S) origin: scheme, host and port, with no userinfo, path, query or
/// fragment. Data controls compare this whole value, so a different host,
/// port or scheme cannot borrow a grant.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Origin {
    scheme: Scheme,
    host: Host,
    port: u16,
}

impl Origin {
    /// Parses exactly an origin. A value with a path, query, fragment or
    /// userinfo is refused rather than reduced.
    pub fn parse(raw: &str) -> Result<Self, OriginError> {
        Self::parse_inner(raw, false)
    }

    /// Reduces an HTTP(S) URL to its origin. The path, query and fragment are
    /// deliberately not kept; userinfo is refused rather than ignored.
    pub fn from_url(raw: &str) -> Result<Self, OriginError> {
        Self::parse_inner(raw, true)
    }

    fn parse_inner(raw: &str, allow_path: bool) -> Result<Self, OriginError> {
        if raw.is_empty() {
            return Err(OriginError::Empty);
        }
        if raw != raw.trim() || raw.chars().any(|c| c.is_control() || c.is_whitespace()) {
            return Err(OriginError::Invalid);
        }
        let (scheme_raw, rest) = raw.split_once("://").ok_or(OriginError::Scheme)?;
        let scheme = Scheme::parse(scheme_raw)?;
        let authority = if allow_path {
            rest.split(['/', '?', '#']).next().unwrap_or(rest)
        } else {
            if rest.contains(['/', '?', '#']) {
                return Err(OriginError::Path);
            }
            rest
        };
        if authority.is_empty() {
            return Err(OriginError::Host);
        }
        if authority.contains('@') {
            return Err(OriginError::UserInfo);
        }
        let (host, port) = parse_authority(authority, scheme)?;
        Ok(Self { scheme, host, port })
    }

    pub fn scheme(&self) -> Scheme {
        self.scheme
    }

    pub fn host(&self) -> &Host {
        &self.host
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn as_str(&self) -> String {
        let host = self.host.as_str();
        if self.port == self.scheme.default_port() {
            format!("{}://{host}", self.scheme.as_str())
        } else {
            format!("{}://{host}:{}", self.scheme.as_str(), self.port)
        }
    }
}

impl fmt::Display for Origin {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.as_str())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Scheme {
    Http,
    Https,
}

impl Scheme {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Http => "http",
            Self::Https => "https",
        }
    }

    fn default_port(self) -> u16 {
        match self {
            Self::Http => 80,
            Self::Https => 443,
        }
    }

    fn parse(raw: &str) -> Result<Self, OriginError> {
        match raw {
            "http" | "http:" => Ok(Self::Http),
            "https" | "https:" => Ok(Self::Https),
            _ => Err(OriginError::Scheme),
        }
    }
}

/// A normalized host. DNS names are ASCII and lowercased; IP literals keep
/// their address type. No host here contains userinfo or a path delimiter.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Host {
    Dns(String),
    Ipv4(Ipv4Addr),
    Ipv6(Ipv6Addr),
}

impl Host {
    pub fn parse(raw: &str) -> Result<Self, OriginError> {
        if raw.is_empty() {
            return Err(OriginError::Host);
        }
        if raw.chars().any(|c| c.is_control() || c.is_whitespace())
            || raw.contains(['@', '/', '\\', '?', '#', '%'])
        {
            return Err(OriginError::Host);
        }
        if let Some(inner) = raw.strip_prefix('[') {
            let inner = inner.strip_suffix(']').ok_or(OriginError::Host)?;
            let ip = inner.parse::<Ipv6Addr>().map_err(|_| OriginError::Ip)?;
            return Ok(Self::Ipv6(ip));
        }
        if raw.contains(':') {
            return Err(OriginError::Host);
        }
        if raw
            .bytes()
            .all(|byte| byte.is_ascii_digit() || byte == b'.')
        {
            let ip = raw.parse::<Ipv4Addr>().map_err(|_| OriginError::Ip)?;
            return Ok(Self::Ipv4(ip));
        }
        if raw.ends_with('.') || raw.len() > 253 {
            return Err(OriginError::Host);
        }
        let mut normalized = String::with_capacity(raw.len());
        for (index, label) in raw.split('.').enumerate() {
            if label.is_empty() || label.len() > 63 {
                return Err(OriginError::Host);
            }
            if label.starts_with('-') || label.ends_with('-') {
                return Err(OriginError::Host);
            }
            if !label
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
            {
                return Err(OriginError::Host);
            }
            if index > 0 {
                normalized.push('.');
            }
            normalized.push_str(&label.to_ascii_lowercase());
        }
        Ok(Self::Dns(normalized))
    }

    pub fn as_str(&self) -> String {
        match self {
            Self::Dns(name) => name.clone(),
            Self::Ipv4(ip) => ip.to_string(),
            Self::Ipv6(ip) => format!("[{ip}]"),
        }
    }
}

fn parse_authority(authority: &str, scheme: Scheme) -> Result<(Host, u16), OriginError> {
    if let Some(rest) = authority.strip_prefix('[') {
        let (inner, after) = rest.split_once(']').ok_or(OriginError::Host)?;
        let host = Host::parse(&format!("[{inner}]"))?;
        if after.is_empty() {
            return Ok((host, scheme.default_port()));
        }
        let port = after.strip_prefix(':').ok_or(OriginError::Host)?;
        return Ok((host, parse_port(port, scheme)?));
    }
    let colons = authority.bytes().filter(|byte| *byte == b':').count();
    if colons > 1 {
        return Err(OriginError::Host);
    }
    if colons == 0 {
        return Ok((Host::parse(authority)?, scheme.default_port()));
    }
    let (host, port) = authority.rsplit_once(':').ok_or(OriginError::Host)?;
    Ok((Host::parse(host)?, parse_port(port, scheme)?))
}

fn parse_port(raw: &str, scheme: Scheme) -> Result<u16, OriginError> {
    if raw.is_empty() || !raw.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(OriginError::Port);
    }
    let port = raw.parse::<u16>().map_err(|_| OriginError::Port)?;
    if port == 0 {
        return Err(OriginError::Port);
    }
    Ok(if port == scheme.default_port() {
        scheme.default_port()
    } else {
        port
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OriginError {
    Empty,
    Invalid,
    Scheme,
    UserInfo,
    Path,
    Host,
    Port,
    Ip,
}

/// One exact profile and origin. This is the only target the data controls
/// accept; there is intentionally no domain-wide or URL-shaped variant.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DataTarget {
    profile: ProfileId,
    origin: Origin,
}

impl DataTarget {
    pub fn new(profile: ProfileId, origin: Origin) -> Self {
        Self { profile, origin }
    }

    pub fn profile(&self) -> &ProfileId {
        &self.profile
    }

    pub fn origin(&self) -> &Origin {
        &self.origin
    }
}

/// What a data request is allowed to do. The person-only capabilities are
/// the ones that clear or reveal shared state: cookies/cache, extra headers
/// and every password operation.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Capability {
    CookieMetadata,
    CookieClear,
    CookieImport,
    SiteDataSummary,
    SiteDataClear,
    ExtraHeaders,
    PasswordList,
    PasswordFill,
    PasswordSave,
    PasswordDelete,
}

impl Capability {
    pub const ALL: [Self; 10] = [
        Self::CookieMetadata,
        Self::CookieClear,
        Self::CookieImport,
        Self::SiteDataSummary,
        Self::SiteDataClear,
        Self::ExtraHeaders,
        Self::PasswordList,
        Self::PasswordFill,
        Self::PasswordSave,
        Self::PasswordDelete,
    ];

    pub fn person_only(self) -> bool {
        matches!(
            self,
            Self::CookieClear
                | Self::CookieImport
                | Self::SiteDataClear
                | Self::ExtraHeaders
                | Self::PasswordList
                | Self::PasswordFill
                | Self::PasswordSave
                | Self::PasswordDelete
        )
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Principal {
    Person,
    Agent,
    App,
}

/// A grant for one profile and one origin. It is not a wildcard and cannot
/// be built for a different target later.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Grant {
    profile: ProfileId,
    origin: Origin,
    principal: Principal,
    capabilities: BTreeSet<Capability>,
}

impl Grant {
    pub fn new(
        profile: ProfileId,
        origin: Origin,
        principal: Principal,
        capabilities: impl IntoIterator<Item = Capability>,
    ) -> Result<Self, DataRefusal> {
        let capabilities: BTreeSet<_> = capabilities.into_iter().collect();
        if principal == Principal::Agent
            && capabilities
                .iter()
                .any(|capability| capability.person_only())
        {
            return Err(DataRefusal::PersonOnly);
        }
        Ok(Self {
            profile,
            origin,
            principal,
            capabilities,
        })
    }

    pub fn person(profile: ProfileId, origin: Origin) -> Self {
        Self {
            profile,
            origin,
            principal: Principal::Person,
            capabilities: Capability::ALL.into_iter().collect(),
        }
    }

    pub fn agent(
        profile: ProfileId,
        origin: Origin,
        capabilities: impl IntoIterator<Item = Capability>,
    ) -> Result<Self, DataRefusal> {
        Self::new(profile, origin, Principal::Agent, capabilities)
    }

    pub fn profile(&self) -> &ProfileId {
        &self.profile
    }

    pub fn origin(&self) -> &Origin {
        &self.origin
    }

    pub fn principal(&self) -> Principal {
        self.principal
    }

    pub fn capabilities(&self) -> &BTreeSet<Capability> {
        &self.capabilities
    }

    /// Checks one request against this grant and the catalog's current tab
    /// bindings. Every part is compared: profile id, origin, principal,
    /// capability and (when supplied) the exact lease generation.
    pub fn authorize(
        &self,
        catalog: &ProfileCatalog,
        request: &DataRequest<'_>,
    ) -> Result<(), DataRefusal> {
        if catalog.profile(request.profile).is_none() {
            return Err(DataRefusal::UnknownProfile);
        }
        if self.profile != *request.profile {
            return Err(DataRefusal::WrongProfile);
        }
        if self.origin != *request.origin {
            return Err(DataRefusal::WrongOrigin);
        }
        if self.principal != request.principal {
            return Err(DataRefusal::WrongPrincipal);
        }
        if !self.capabilities.contains(&request.capability) {
            return Err(DataRefusal::NotGranted);
        }
        if request.capability.person_only() && request.principal == Principal::Agent {
            return Err(DataRefusal::PersonOnly);
        }
        if let Some(lease) = request.lease {
            if !catalog.lease_is_current(lease) || lease.profile() != request.profile {
                return Err(DataRefusal::StaleLease);
            }
        }
        Ok(())
    }
}

/// One data operation. `lease` is optional for profile-wide reads; tab-bound
/// operations pass the lease so a switch invalidates them.
#[derive(Clone, Copy, Debug)]
pub struct DataRequest<'a> {
    pub profile: &'a ProfileId,
    pub origin: &'a Origin,
    pub principal: Principal,
    pub capability: Capability,
    pub lease: Option<&'a ProfileLease>,
}

impl<'a> DataRequest<'a> {
    pub fn new(target: &'a DataTarget, principal: Principal, capability: Capability) -> Self {
        Self {
            profile: target.profile(),
            origin: target.origin(),
            principal,
            capability,
            lease: None,
        }
    }

    pub fn with_lease(mut self, lease: &'a ProfileLease) -> Self {
        self.lease = Some(lease);
        self
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DataRefusal {
    UnknownProfile,
    WrongProfile,
    WrongOrigin,
    WrongPrincipal,
    NotGranted,
    PersonOnly,
    StaleLease,
    MissingLease,
    SharedProfile,
    NotClearable,
}

/// A cookie as metadata only. There is deliberately no value field, so a
/// cookie read cannot become a plaintext bulk export by construction.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CookieMeta {
    pub name: CookieName,
    pub domain: Option<CookieDomain>,
    pub path: Option<CookiePath>,
    pub secure: bool,
    pub http_only: bool,
    pub session: bool,
    pub expires: Option<i64>,
    pub partitioned: bool,
}

/// What a cookie clear may act on. It is always one exact origin in one
/// exact profile; a bare domain or a whole-profile delete is not offered.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CookieClearPlan {
    pub target: DataTarget,
}

impl CookieClearPlan {
    pub fn new(target: DataTarget) -> Self {
        Self { target }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct CookieName(String);

impl CookieName {
    pub fn parse(raw: &str) -> Result<Self, CookieError> {
        if raw.is_empty() || raw.len() > 256 {
            return Err(CookieError::Name);
        }
        if !raw.bytes().all(is_cookie_token_byte) {
            return Err(CookieError::Name);
        }
        Ok(Self(raw.to_owned()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

fn is_cookie_token_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric()
        || matches!(
            byte,
            b'!' | b'#'
                | b'$'
                | b'%'
                | b'&'
                | b'\''
                | b'*'
                | b'+'
                | b'-'
                | b'.'
                | b'^'
                | b'_'
                | b'`'
                | b'|'
                | b'~'
        )
}

/// A normalized cookie domain, with an optional leading dot for a
/// domain-scoped cookie. The host part uses the same validation as an origin.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct CookieDomain {
    host: Host,
    include_subdomains: bool,
}

impl CookieDomain {
    pub fn parse(raw: &str) -> Result<Self, CookieError> {
        if raw.is_empty() || raw != raw.trim() {
            return Err(CookieError::Domain);
        }
        let (include_subdomains, host) = match raw.strip_prefix('.') {
            Some(rest) => (true, rest.trim_start_matches('.')),
            None => (false, raw),
        };
        if host.is_empty() {
            return Err(CookieError::Domain);
        }
        let host = Host::parse(host).map_err(|_| CookieError::Domain)?;
        Ok(Self {
            host,
            include_subdomains,
        })
    }

    pub fn host(&self) -> &Host {
        &self.host
    }

    pub fn include_subdomains(&self) -> bool {
        self.include_subdomains
    }

    pub fn as_str(&self) -> String {
        if self.include_subdomains {
            format!(".{}", self.host.as_str())
        } else {
            self.host.as_str()
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct CookiePath(String);

impl CookiePath {
    pub fn parse(raw: &str) -> Result<Self, CookieError> {
        if raw.is_empty()
            || raw.len() > 1024
            || !raw.starts_with('/')
            || raw.chars().any(char::is_control)
        {
            return Err(CookieError::Path);
        }
        Ok(Self(raw.to_owned()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CookieError {
    Name,
    Domain,
    Path,
}

/// A browser source T3 Code's import contract knows. The names are the
/// source ids shown to the person choosing a browser.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum CookieImportSource {
    Chrome,
    Chromium,
    Edge,
    Brave,
    Vivaldi,
    Opera,
    Arc,
    Helium,
    Firefox,
    Zen,
    Safari,
}

impl CookieImportSource {
    pub fn parse(raw: &str) -> Result<Self, ProfileError> {
        let source = match raw {
            "chrome" => Self::Chrome,
            "chromium" => Self::Chromium,
            "edge" => Self::Edge,
            "brave" => Self::Brave,
            "vivaldi" => Self::Vivaldi,
            "opera" => Self::Opera,
            "arc" => Self::Arc,
            "helium" => Self::Helium,
            "firefox" => Self::Firefox,
            "zen" => Self::Zen,
            "safari" => Self::Safari,
            _ => return Err(ProfileError::InvalidSource),
        };
        Ok(source)
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Chrome => "chrome",
            Self::Chromium => "chromium",
            Self::Edge => "edge",
            Self::Brave => "brave",
            Self::Vivaldi => "vivaldi",
            Self::Opera => "opera",
            Self::Arc => "arc",
            Self::Helium => "helium",
            Self::Firefox => "firefox",
            Self::Zen => "zen",
            Self::Safari => "safari",
        }
    }
}

/// One named profile of an installed browser. The directory is a display
/// selection, not a path: separators, `..` and control bytes are refused.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct SourceProfileDirectory(String);

impl SourceProfileDirectory {
    pub fn parse(raw: &str) -> Result<Self, ProfileError> {
        if raw.is_empty() {
            return Err(ProfileError::EmptySourceProfile);
        }
        if raw != raw.trim()
            || raw.len() > 128
            || raw == "."
            || raw == ".."
            || raw.contains(['/', '\\'])
            || raw.contains("..")
            || raw.chars().any(char::is_control)
        {
            return Err(ProfileError::InvalidSourceProfile);
        }
        Ok(Self(raw.to_owned()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ImportConsent {
    /// A person chose the source and the target in the app's own UI.
    Person,
    /// An agent may not begin a migration or clone.
    Agent,
}

/// A planned cookie import. It names one source profile and one existing
/// persistent target; it carries no cookie values and no filesystem path.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CookieImportPlan {
    source: CookieImportSource,
    source_profile: SourceProfileDirectory,
    target: ProfileId,
    target_storage: PersistentStorage,
}

impl CookieImportPlan {
    pub fn new(
        catalog: &ProfileCatalog,
        source: CookieImportSource,
        source_profile: SourceProfileDirectory,
        target: ProfileId,
        consent: ImportConsent,
    ) -> Result<Self, ProfileError> {
        if consent != ImportConsent::Person {
            return Err(ProfileError::NeedsPerson);
        }
        let found = catalog
            .profile(&target)
            .ok_or(ProfileError::UnknownProfile)?;
        let storage = found
            .storage()
            .ok_or(ProfileError::TargetMustBePersistent)?
            .clone();
        Ok(Self {
            source,
            source_profile,
            target,
            target_storage: storage,
        })
    }

    pub fn source(&self) -> CookieImportSource {
        self.source
    }

    pub fn source_profile(&self) -> &SourceProfileDirectory {
        &self.source_profile
    }

    pub fn target(&self) -> &ProfileId {
        &self.target
    }

    pub fn target_storage(&self) -> &PersistentStorage {
        &self.target_storage
    }
}

/// Counts and skipped domains only. Cookie values never appear in an import
/// result.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CookieImportResult {
    imported: u32,
    skipped: u32,
    skipped_domains: Vec<CookieDomain>,
}

impl CookieImportResult {
    pub fn new(
        imported: u32,
        skipped: u32,
        skipped_domains: impl IntoIterator<Item = CookieDomain>,
    ) -> Result<Self, ProfileError> {
        let mut unique = BTreeSet::new();
        for domain in skipped_domains {
            unique.insert(domain);
        }
        if unique.len() > 64 {
            return Err(ProfileError::TooManySkippedDomains);
        }
        Ok(Self {
            imported,
            skipped,
            skipped_domains: unique.into_iter().collect(),
        })
    }

    pub fn imported(&self) -> u32 {
        self.imported
    }

    pub fn skipped(&self) -> u32 {
        self.skipped
    }

    pub fn skipped_domains(&self) -> &[CookieDomain] {
        &self.skipped_domains
    }
}

/// Site data is summarized by kind and size only. There is no key/value
/// list, so a general read cannot enumerate tokens.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum SiteDataType {
    /// Local storage. Chromium 156's `local_storage` mask also clears session
    /// storage for the same origin and profile.
    LocalStorage,
    /// Session storage alone. It has no origin-wide clear of its own; close
    /// the tab or clear `LocalStorage`.
    SessionStorage,
    IndexedDatabase,
    /// The Cache Storage API (CacheStorage), not the HTTP disk cache.
    Cache,
    ServiceWorkers,
    /// Every kind above that has a fixed origin-scoped command. It still
    /// excludes cookies, file systems, shader cache and the HTTP cache.
    AllSiteData,
}

/// The fixed `storageTypes` value for `Storage.clearDataForOrigin`. It is the
/// only list the product sends: no caller, page or agent can add a type.
pub const SITE_DATA_CLEAR_TYPES: &str = "local_storage,indexeddb,service_workers,cache_storage";

impl SiteDataType {
    /// The CDP storage token(s) this kind clears. `None` means this kind has
    /// no supported origin-scoped clear.
    pub fn storage_types(self) -> Option<&'static str> {
        match self {
            Self::LocalStorage => Some("local_storage"),
            Self::IndexedDatabase => Some("indexeddb"),
            Self::Cache => Some("cache_storage"),
            Self::ServiceWorkers => Some("service_workers"),
            Self::AllSiteData => Some(SITE_DATA_CLEAR_TYPES),
            Self::SessionStorage => None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SiteDataSummary {
    pub data: SiteDataType,
    pub entries: u64,
    pub bytes: u64,
}

/// A clear for one exact profile and origin, with the exact binding that
/// authorized it. The plan carries no page, path, cookie, key or value.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SiteDataClearPlan {
    target: DataTarget,
    data: SiteDataType,
    lease: ProfileLease,
    storage_types: &'static str,
}

impl SiteDataClearPlan {
    /// Checks one person-only `SiteDataClear` request against the catalog and
    /// its exact lease. The profile must be exclusive (see
    /// [`ProfileCatalog::exclusive_binding`]); the default/shared profiles are
    /// refused. `SessionStorage` is not a supported clear target.
    pub fn new(
        catalog: &ProfileCatalog,
        grant: &Grant,
        request: &DataRequest<'_>,
        data: SiteDataType,
    ) -> Result<Self, DataRefusal> {
        if request.capability != Capability::SiteDataClear {
            return Err(DataRefusal::NotClearable);
        }
        let lease = request.lease.ok_or(DataRefusal::MissingLease)?;
        grant.authorize(catalog, request)?;
        if !catalog.exclusive_binding(lease) {
            return Err(DataRefusal::SharedProfile);
        }
        let storage_types = data.storage_types().ok_or(DataRefusal::NotClearable)?;
        Ok(Self {
            target: DataTarget::new(request.profile.clone(), request.origin.clone()),
            data,
            lease: lease.clone(),
            storage_types,
        })
    }

    pub fn target(&self) -> &DataTarget {
        &self.target
    }

    pub fn data(&self) -> SiteDataType {
        self.data
    }

    pub fn lease(&self) -> &ProfileLease {
        &self.lease
    }

    pub fn storage_types(&self) -> &'static str {
        self.storage_types
    }
}

/// The exact Browser tab, main frame, document, load and profile binding
/// captured when the person asks to reset site data. It is compared again
/// before the command and after its reply. A mismatch means no command or no
/// success; a captured plan never retargets itself.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SiteDataClearWitness {
    plan: SiteDataClearPlan,
    page: u64,
    document: u64,
    frame: String,
    loads: u32,
    address: String,
    epoch: u64,
}

impl SiteDataClearWitness {
    pub fn new(
        plan: SiteDataClearPlan,
        page: u64,
        document: u64,
        frame: String,
        loads: u32,
        address: String,
        epoch: u64,
    ) -> Self {
        Self {
            plan,
            page,
            document,
            frame,
            loads,
            address,
            epoch,
        }
    }

    pub fn plan(&self) -> &SiteDataClearPlan {
        &self.plan
    }

    pub fn target(&self) -> &DataTarget {
        self.plan.target()
    }

    pub fn origin(&self) -> &Origin {
        self.plan.target().origin()
    }

    pub fn profile(&self) -> &ProfileId {
        self.plan.lease().profile()
    }

    pub fn storage_types(&self) -> &'static str {
        self.plan.storage_types()
    }

    pub fn page(&self) -> u64 {
        self.page
    }

    pub fn document(&self) -> u64 {
        self.document
    }

    pub fn frame(&self) -> &str {
        &self.frame
    }

    pub fn loads(&self) -> u32 {
        self.loads
    }

    pub fn address(&self) -> &str {
        &self.address
    }

    pub fn epoch(&self) -> u64 {
        self.epoch
    }

    /// Whether the live Browser state is still exactly the captured one. The
    /// caller supplies its own current selection, exclusivity and IDs; this
    /// type never reads CEF, a page or storage.
    pub fn matches(&self, live: &SiteDataClearLive<'_>) -> bool {
        live.selected
            && live.exclusive
            && self.plan.lease() == live.lease
            && self.plan.target() == live.target
            && self.page == live.page
            && self.document == live.document
            && self.frame == live.frame
            && self.loads == live.loads
            && self.address == live.address
            && self.epoch == live.epoch
    }
}

/// The parent's current Browser state, compared to a
/// [`SiteDataClearWitness`] without starting a command.
#[derive(Clone, Copy, Debug)]
pub struct SiteDataClearLive<'a> {
    pub lease: &'a ProfileLease,
    pub target: &'a DataTarget,
    pub page: u64,
    pub document: u64,
    pub frame: &'a str,
    pub loads: u32,
    pub address: &'a str,
    pub epoch: u64,
    pub selected: bool,
    pub exclusive: bool,
}

/// The kind of secret an opaque handle stands for.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum SecretPurpose {
    Password,
    ExtraHeader,
}

/// A short opaque token minted by the parent. It is a handle, never the
/// secret; its debug form is redacted so a log cannot leak it.
#[derive(Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct OpaqueToken(String);

impl OpaqueToken {
    pub fn parse(raw: &str) -> Result<Self, ProfileError> {
        if raw.is_empty()
            || raw != raw.trim()
            || raw.len() > 128
            || !raw
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':'))
        {
            return Err(ProfileError::InvalidToken);
        }
        Ok(Self(raw.to_owned()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for OpaqueToken {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("OpaqueToken(<redacted>)")
    }
}

/// A password or header value, bound to one profile and one origin. The
/// parent's vault resolves `handle()`; this type has no plaintext field.
#[derive(Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct SecretRef {
    profile: ProfileId,
    origin: Origin,
    purpose: SecretPurpose,
    token: OpaqueToken,
}

impl SecretRef {
    pub fn new(
        profile: ProfileId,
        origin: Origin,
        purpose: SecretPurpose,
        token: OpaqueToken,
    ) -> Self {
        Self {
            profile,
            origin,
            purpose,
            token,
        }
    }

    pub fn profile(&self) -> &ProfileId {
        &self.profile
    }

    pub fn origin(&self) -> &Origin {
        &self.origin
    }

    pub fn purpose(&self) -> SecretPurpose {
        self.purpose
    }

    pub fn handle(&self) -> &OpaqueToken {
        &self.token
    }

    pub fn matches(&self, profile: &ProfileId, origin: &Origin, purpose: SecretPurpose) -> bool {
        &self.profile == profile && &self.origin == origin && self.purpose == purpose
    }
}

impl fmt::Debug for SecretRef {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SecretRef")
            .field("profile", &self.profile)
            .field("origin", &self.origin)
            .field("purpose", &self.purpose)
            .field("handle", &"<redacted>")
            .finish()
    }
}

/// What an opaque file handle is for. It carries an owner and, when the
/// chooser gave one, the exact tab, mirroring T3's `offeredTo` controller.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FilePurpose {
    ImportSource,
    Upload,
    Download,
}

#[derive(Clone, PartialEq, Eq)]
pub struct FileRef {
    owner: OwnerId,
    tab: Option<TabId>,
    purpose: FilePurpose,
    token: OpaqueToken,
}

impl FileRef {
    pub fn new(
        owner: OwnerId,
        tab: Option<TabId>,
        purpose: FilePurpose,
        token: OpaqueToken,
    ) -> Self {
        Self {
            owner,
            tab,
            purpose,
            token,
        }
    }

    pub fn owner(&self) -> &OwnerId {
        &self.owner
    }

    pub fn tab(&self) -> Option<&TabId> {
        self.tab.as_ref()
    }

    pub fn purpose(&self) -> FilePurpose {
        self.purpose
    }

    pub fn handle(&self) -> &OpaqueToken {
        &self.token
    }

    pub fn belongs_to(&self, owner: &OwnerId, tab: Option<&TabId>, purpose: FilePurpose) -> bool {
        &self.owner == owner && self.tab.as_ref() == tab && self.purpose == purpose
    }
}

impl fmt::Debug for FileRef {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("FileRef")
            .field("owner", &self.owner)
            .field("tab", &self.tab)
            .field("purpose", &self.purpose)
            .field("handle", &"<redacted>")
            .finish()
    }
}

/// A header name allowed to be set through the typed control. Framing and
/// cookie headers are refused; a secret-bearing header such as
/// `Authorization` is allowed only with a [`SecretRef`].
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct HeaderName(String);

impl HeaderName {
    pub fn parse(raw: &str) -> Result<Self, HeaderError> {
        if raw.is_empty() || raw.len() > 64 {
            return Err(HeaderError::Name);
        }
        let lower = raw.to_ascii_lowercase();
        if !lower.bytes().all(is_header_token_byte) {
            return Err(HeaderError::Name);
        }
        if matches!(
            lower.as_str(),
            "host"
                | "connection"
                | "content-length"
                | "transfer-encoding"
                | "upgrade"
                | "cookie"
                | "set-cookie"
        ) {
            return Err(HeaderError::ForbiddenName);
        }
        Ok(Self(lower))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

fn is_header_token_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric()
        || matches!(
            byte,
            b'!' | b'#'
                | b'$'
                | b'%'
                | b'&'
                | b'\''
                | b'*'
                | b'+'
                | b'-'
                | b'.'
                | b'^'
                | b'_'
                | b'`'
                | b'|'
                | b'~'
        )
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HeaderRule {
    profile: ProfileId,
    origin: Origin,
    name: HeaderName,
    value: SecretRef,
}

impl HeaderRule {
    pub fn new(
        profile: ProfileId,
        origin: Origin,
        name: HeaderName,
        value: SecretRef,
    ) -> Result<Self, HeaderError> {
        if value.purpose() != SecretPurpose::ExtraHeader {
            return Err(HeaderError::WrongSecretPurpose);
        }
        if !value.matches(&profile, &origin, SecretPurpose::ExtraHeader) {
            return Err(HeaderError::WrongSecretScope);
        }
        Ok(Self {
            profile,
            origin,
            name,
            value,
        })
    }

    pub fn profile(&self) -> &ProfileId {
        &self.profile
    }

    pub fn origin(&self) -> &Origin {
        &self.origin
    }

    pub fn name(&self) -> &HeaderName {
        &self.name
    }

    pub fn value(&self) -> &SecretRef {
        &self.value
    }
}

/// The parent-owned rule set. It is a value, not a global, and has no
/// serialization: dropping it at browser shutdown is the intended lifetime.
#[derive(Clone, Debug, Default)]
pub struct HeaderRuleSet {
    rules: Vec<HeaderRule>,
}

impl HeaderRuleSet {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn len(&self) -> usize {
        self.rules.len()
    }

    pub fn is_empty(&self) -> bool {
        self.rules.is_empty()
    }

    /// Sets or replaces the rule for one profile, origin and header name.
    pub fn set(&mut self, rule: HeaderRule) -> Result<Option<HeaderRule>, HeaderError> {
        if let Some(index) = self.rules.iter().position(|existing| {
            existing.profile == rule.profile
                && existing.origin == rule.origin
                && existing.name == rule.name
        }) {
            return Ok(Some(std::mem::replace(&mut self.rules[index], rule)));
        }
        if self.rules.len() >= MAX_HEADER_RULES {
            return Err(HeaderError::TooManyRules);
        }
        self.rules.push(rule);
        Ok(None)
    }

    pub fn remove(&mut self, profile: &ProfileId, origin: &Origin, name: &HeaderName) -> bool {
        let before = self.rules.len();
        self.rules.retain(|rule| {
            !(&rule.profile == profile && &rule.origin == origin && &rule.name == name)
        });
        self.rules.len() != before
    }

    pub fn clear_origin(&mut self, profile: &ProfileId, origin: &Origin) -> usize {
        let before = self.rules.len();
        self.rules
            .retain(|rule| !(&rule.profile == profile && &rule.origin == origin));
        before - self.rules.len()
    }

    pub fn clear_profile(&mut self, profile: &ProfileId) -> usize {
        let before = self.rules.len();
        self.rules.retain(|rule| &rule.profile != profile);
        before - self.rules.len()
    }

    pub fn clear(&mut self) {
        self.rules.clear();
    }

    /// The rules that apply to exactly this profile and origin. Nothing from
    /// another tab, profile or origin is returned.
    pub fn matching(&self, profile: &ProfileId, origin: &Origin) -> Vec<&HeaderRule> {
        self.rules
            .iter()
            .filter(|rule| &rule.profile == profile && &rule.origin == origin)
            .collect()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HeaderError {
    Name,
    ForbiddenName,
    WrongSecretPurpose,
    WrongSecretScope,
    TooManyRules,
}

/// A per-document handle for one password field. It has no selector and no
/// value, and is tied to the profile, origin, tab and document that issued it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PasswordFieldRef {
    profile: ProfileId,
    origin: Origin,
    tab: TabId,
    document: DocumentId,
    instance: ProfileInstance,
    token: OpaqueToken,
}

impl PasswordFieldRef {
    /// Binds the field to the tab's exact profile generation. A later switch
    /// of that tab makes `catalog.field_is_current` false.
    pub fn for_lease(
        lease: &ProfileLease,
        origin: Origin,
        document: DocumentId,
        token: OpaqueToken,
    ) -> Self {
        Self {
            profile: lease.profile.clone(),
            origin,
            tab: lease.tab.clone(),
            document,
            instance: lease.instance,
            token,
        }
    }

    pub fn profile(&self) -> &ProfileId {
        &self.profile
    }

    pub fn origin(&self) -> &Origin {
        &self.origin
    }

    pub fn tab(&self) -> &TabId {
        &self.tab
    }

    pub fn document(&self) -> &DocumentId {
        &self.document
    }

    pub fn instance(&self) -> ProfileInstance {
        self.instance
    }

    pub fn handle(&self) -> &OpaqueToken {
        &self.token
    }

    pub fn matches_lease(&self, lease: &ProfileLease) -> bool {
        self.tab == lease.tab && self.profile == lease.profile && self.instance == lease.instance
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PasswordAction {
    List,
    Fill,
    Save,
    Update,
    Delete,
    NeverSave,
}

/// A password-manager request that contains no password. `Fill` carries a
/// field token and an opaque credential handle; the vault resolves the value
/// only after this boundary has accepted the exact scope.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PasswordRequest {
    action: PasswordAction,
    principal: Principal,
    target: DataTarget,
    field: Option<PasswordFieldRef>,
    credential: Option<SecretRef>,
}

impl PasswordRequest {
    pub fn list(target: DataTarget, principal: Principal) -> Result<Self, PasswordError> {
        Self::build(PasswordAction::List, principal, target, None, None)
    }

    pub fn fill(
        field: PasswordFieldRef,
        credential: SecretRef,
        principal: Principal,
    ) -> Result<Self, PasswordError> {
        let target = DataTarget::new(field.profile().clone(), field.origin().clone());
        Self::build(
            PasswordAction::Fill,
            principal,
            target,
            Some(field),
            Some(credential),
        )
    }

    pub fn save(
        target: DataTarget,
        credential: SecretRef,
        principal: Principal,
    ) -> Result<Self, PasswordError> {
        Self::build(
            PasswordAction::Save,
            principal,
            target,
            None,
            Some(credential),
        )
    }

    pub fn update(
        target: DataTarget,
        credential: SecretRef,
        principal: Principal,
    ) -> Result<Self, PasswordError> {
        Self::build(
            PasswordAction::Update,
            principal,
            target,
            None,
            Some(credential),
        )
    }

    pub fn delete(
        target: DataTarget,
        credential: SecretRef,
        principal: Principal,
    ) -> Result<Self, PasswordError> {
        Self::build(
            PasswordAction::Delete,
            principal,
            target,
            None,
            Some(credential),
        )
    }

    pub fn never_save(target: DataTarget, principal: Principal) -> Result<Self, PasswordError> {
        Self::build(PasswordAction::NeverSave, principal, target, None, None)
    }

    fn build(
        action: PasswordAction,
        principal: Principal,
        target: DataTarget,
        field: Option<PasswordFieldRef>,
        credential: Option<SecretRef>,
    ) -> Result<Self, PasswordError> {
        let request = Self {
            action,
            principal,
            target,
            field,
            credential,
        };
        request.validate()?;
        Ok(request)
    }

    /// Checks the scope and that a fill's field still belongs to the tab's
    /// current profile binding. The parent calls this at fill time, after any
    /// switch or navigation.
    pub fn authorize(&self, catalog: &ProfileCatalog) -> Result<(), PasswordError> {
        self.validate()?;
        if catalog.profile(self.target.profile()).is_none() {
            return Err(PasswordError::UnknownProfile);
        }
        if let Some(field) = &self.field {
            if !catalog.field_is_current(field) {
                return Err(PasswordError::StaleField);
            }
        }
        Ok(())
    }

    pub fn validate(&self) -> Result<(), PasswordError> {
        if matches!(self.principal, Principal::Agent) {
            return Err(PasswordError::PersonOnly);
        }
        match self.action {
            PasswordAction::List | PasswordAction::NeverSave => {
                if self.field.is_some() || self.credential.is_some() {
                    return Err(PasswordError::UnexpectedHandle);
                }
            }
            PasswordAction::Fill => {
                let field = self.field.as_ref().ok_or(PasswordError::MissingField)?;
                if field.profile() != self.target.profile()
                    || field.origin() != self.target.origin()
                {
                    return Err(PasswordError::WrongScope);
                }
                let credential = self
                    .credential
                    .as_ref()
                    .ok_or(PasswordError::MissingCredential)?;
                self.check_credential(credential)?;
            }
            PasswordAction::Save | PasswordAction::Update | PasswordAction::Delete => {
                let credential = self
                    .credential
                    .as_ref()
                    .ok_or(PasswordError::MissingCredential)?;
                self.check_credential(credential)?;
            }
        }
        Ok(())
    }

    fn check_credential(&self, credential: &SecretRef) -> Result<(), PasswordError> {
        if credential.purpose() != SecretPurpose::Password {
            return Err(PasswordError::WrongSecretPurpose);
        }
        if !credential.matches(
            self.target.profile(),
            self.target.origin(),
            SecretPurpose::Password,
        ) {
            return Err(PasswordError::WrongScope);
        }
        Ok(())
    }

    pub fn action(&self) -> PasswordAction {
        self.action
    }

    pub fn principal(&self) -> Principal {
        self.principal
    }

    pub fn target(&self) -> &DataTarget {
        &self.target
    }

    pub fn field(&self) -> Option<&PasswordFieldRef> {
        self.field.as_ref()
    }

    pub fn credential(&self) -> Option<&SecretRef> {
        self.credential.as_ref()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PasswordError {
    PersonOnly,
    WrongScope,
    WrongSecretPurpose,
    MissingField,
    MissingCredential,
    UnexpectedHandle,
    UnknownProfile,
    StaleField,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn id(raw: &str) -> ProfileId {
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

    fn document(raw: &str) -> DocumentId {
        DocumentId::parse(raw).unwrap()
    }

    fn origin(raw: &str) -> Origin {
        Origin::parse(raw).unwrap()
    }

    fn token(raw: &str) -> OpaqueToken {
        OpaqueToken::parse(raw).unwrap()
    }

    fn password_secret(profile: &ProfileId, origin: &Origin) -> SecretRef {
        SecretRef::new(
            profile.clone(),
            origin.clone(),
            SecretPurpose::Password,
            token("credential-1"),
        )
    }

    fn header_secret(profile: &ProfileId, origin: &Origin) -> SecretRef {
        SecretRef::new(
            profile.clone(),
            origin.clone(),
            SecretPurpose::ExtraHeader,
            token("header-value-1"),
        )
    }

    fn catalog_with_work() -> (ProfileCatalog, ProfileId) {
        let mut catalog = ProfileCatalog::new();
        let work = id("work");
        catalog
            .add_persistent(work.clone(), label("Work"), owner("thread-a"))
            .unwrap();
        (catalog, work)
    }

    fn isolated_profile(
        catalog: &mut ProfileCatalog,
        profile: &str,
        owner_id: &str,
        tab_id: &str,
    ) -> ProfileLease {
        catalog
            .add_isolated(
                id(profile),
                label("Temporary"),
                owner(owner_id),
                tab(tab_id),
            )
            .unwrap();
        catalog
            .assign_tab(tab(tab_id), owner(owner_id), &id(profile))
            .unwrap()
    }

    fn site_plan(
        catalog: &ProfileCatalog,
        lease: &ProfileLease,
        raw_origin: &str,
        data: SiteDataType,
    ) -> Result<SiteDataClearPlan, DataRefusal> {
        let origin = origin(raw_origin);
        let target = DataTarget::new(lease.profile().clone(), origin.clone());
        let grant = Grant::person(lease.profile().clone(), origin);
        let request = DataRequest::new(&target, Principal::Person, Capability::SiteDataClear)
            .with_lease(lease);
        SiteDataClearPlan::new(catalog, &grant, &request, data)
    }

    /// A synthetic store with profile/origin/kind entries. It is only a
    /// policy fixture; it never touches CEF, a profile directory or a page.
    #[derive(Clone, Default)]
    struct FakeSiteStore {
        entries: BTreeMap<(String, String, String), String>,
    }

    impl FakeSiteStore {
        fn put(&mut self, profile: &str, origin: &str, kind: &str) {
            self.entries.insert(
                (profile.to_owned(), origin.to_owned(), kind.to_owned()),
                "present".to_owned(),
            );
        }

        fn has(&self, profile: &str, origin: &str, kind: &str) -> bool {
            self.entries
                .contains_key(&(profile.to_owned(), origin.to_owned(), kind.to_owned()))
        }

        fn apply(&mut self, plan: &SiteDataClearPlan) {
            let profile = plan.target().profile().as_str().to_owned();
            let origin = plan.target().origin().as_str();
            let kinds: Vec<&str> = plan
                .storage_types()
                .split(',')
                .flat_map(|kind| {
                    if kind == "local_storage" {
                        vec!["local_storage", "session_storage"]
                    } else {
                        vec![kind]
                    }
                })
                .collect();
            self.entries
                .retain(|(entry_profile, entry_origin, entry_kind), _| {
                    !(entry_profile == &profile
                        && entry_origin == &origin
                        && kinds.contains(&entry_kind.as_str()))
                });
        }
    }

    #[test]
    fn launcher_is_the_existing_default() {
        let catalog = ProfileCatalog::new();
        let launcher = catalog.default_profile();
        assert_eq!(launcher.id().as_str(), DEFAULT_PROFILE_ID);
        assert_eq!(launcher.label().as_str(), "Default");
        assert_eq!(launcher.kind(), ProfileKind::Persistent);
        assert_eq!(launcher.storage(), Some(&PersistentStorage::Launcher));
        assert_eq!(
            catalog.profile_owner(launcher.id()).unwrap().as_str(),
            APP_OWNER
        );
        assert_eq!(catalog.len(), 1);
    }

    #[test]
    fn persistent_storage_is_stable_and_never_a_path() {
        let first = StorageId::for_profile(&id("work"));
        let again = StorageId::for_profile(&id("work"));
        let other = StorageId::for_profile(&id("work-two"));
        assert_eq!(first, again);
        assert_ne!(first, other);
        assert!(first.as_str().starts_with(STORAGE_PREFIX));
        assert!(!first.as_str().contains('/'));
        assert!(!first.as_str().contains('\\'));
        assert_eq!(
            first.resolve_under(Path::new("/tmp/profiles")),
            PathBuf::from("/tmp/profiles").join(first.as_str())
        );
        assert_eq!(
            PersistentStorage::Launcher.resolve_with(
                Path::new("/tmp/launcher-profile"),
                Path::new("/tmp/profiles")
            ),
            PathBuf::from("/tmp/launcher-profile")
        );
        assert_eq!(
            PersistentStorage::AppOwned(first.clone()).resolve_with(
                Path::new("/tmp/launcher-profile"),
                Path::new("/tmp/profiles")
            ),
            PathBuf::from("/tmp/profiles").join(first.as_str())
        );
        assert_eq!(StorageId::parse(first.as_str()).unwrap(), first);
        for bad in [
            "../work",
            "/tmp/profile",
            "tb-browser-profile-v1-..",
            "tb-browser-profile-v1-a/b",
            "other-prefix",
        ] {
            assert!(StorageId::parse(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn profile_ids_and_labels_are_bounded() {
        assert!(ProfileId::parse("work").is_ok());
        assert!(ProfileId::parse("work-2").is_ok());
        for bad in ["", " work", "work/team", "work\\team", "..", "a:b", "é"] {
            assert!(ProfileId::parse(bad).is_err(), "{bad}");
        }
        assert!(ProfileId::parse(&"a".repeat(MAX_PROFILE_ID_BYTES)).is_ok());
        assert!(ProfileId::parse(&"a".repeat(MAX_PROFILE_ID_BYTES + 1)).is_err());

        assert!(ProfileLabel::parse("Work account").is_ok());
        assert!(ProfileLabel::parse("仕事").is_ok());
        assert!(ProfileLabel::parse(" Work").is_err());
        assert!(ProfileLabel::parse("Work\n").is_err());
        assert!(ProfileLabel::parse(&"a".repeat(MAX_PROFILE_LABEL_BYTES + 1)).is_err());

        assert!(OwnerId::parse("thread-a").is_ok());
        assert!(OwnerId::parse("thread/a").is_err());
        assert!(TabId::parse("tab-1").is_ok());
        assert!(TabId::parse("tab/1").is_err());
        assert!(DocumentId::parse("doc-1").is_ok());
        assert!(DocumentId::parse("").is_err());
    }

    #[test]
    fn isolated_profile_belongs_to_one_tab() {
        let mut catalog = ProfileCatalog::new();
        let isolated = id("isolated-1");
        catalog
            .add_isolated(
                isolated.clone(),
                label("Temporary"),
                owner("thread-a"),
                tab("tab-1"),
            )
            .unwrap();
        let lease = catalog
            .assign_tab(tab("tab-1"), owner("thread-a"), &isolated)
            .unwrap();
        assert_eq!(lease.profile(), &isolated);
        assert_eq!(lease.instance().get(), 1);
        assert!(matches!(
            catalog.assign_tab(tab("tab-2"), owner("thread-a"), &isolated),
            Err(ProfileError::IsolatedProfileTabMismatch)
        ));
        assert!(catalog.profile(&isolated).unwrap().storage().is_none());
    }

    #[test]
    fn switching_a_tab_makes_the_old_lease_stale() {
        let (mut catalog, work) = catalog_with_work();
        let default = ProfileId::default_profile();
        let first = catalog
            .assign_tab(tab("tab-1"), owner("thread-a"), &default)
            .unwrap();
        assert!(catalog.lease_is_current(&first));
        let second = catalog.switch_tab(&tab("tab-1"), &work).unwrap();
        assert!(!catalog.lease_is_current(&first));
        assert!(catalog.lease_is_current(&second));
        assert_eq!(second.profile(), &work);
        assert!(second.instance().get() > first.instance().get());
    }

    #[test]
    fn a_private_profile_only_admits_its_owner() {
        let (mut catalog, work) = catalog_with_work();
        assert!(matches!(
            catalog.assign_tab(tab("tab-1"), owner("thread-b"), &work),
            Err(ProfileError::NotOwner)
        ));
        let default = ProfileId::default_profile();
        assert!(catalog
            .assign_tab(tab("tab-1"), owner("thread-b"), &default)
            .is_ok());
    }

    #[test]
    fn the_launcher_profile_is_never_deleted() {
        let catalog = ProfileCatalog::new();
        let default = ProfileId::default_profile();
        assert_eq!(
            catalog.plan_delete(&default, &OwnerId::app(), Actor::App),
            DeleteDecision::Denied {
                profile: default.clone(),
                reason: DeleteRefusal::LauncherProfile,
            }
        );
        assert_eq!(
            catalog.plan_delete(&id("missing"), &OwnerId::app(), Actor::Person),
            DeleteDecision::Denied {
                profile: id("missing"),
                reason: DeleteRefusal::UnknownProfile,
            }
        );
    }

    #[test]
    fn delete_needs_the_owner_and_no_live_tab() {
        let (mut catalog, work) = catalog_with_work();
        assert_eq!(
            catalog.plan_delete(&work, &owner("thread-b"), Actor::Person),
            DeleteDecision::Denied {
                profile: work.clone(),
                reason: DeleteRefusal::NotOwner,
            }
        );
        let lease = catalog
            .assign_tab(tab("tab-1"), owner("thread-a"), &work)
            .unwrap();
        assert_eq!(
            catalog.plan_delete(&work, &owner("thread-a"), Actor::Person),
            DeleteDecision::Denied {
                profile: work.clone(),
                reason: DeleteRefusal::InUse {
                    tabs: vec![tab("tab-1")],
                },
            }
        );
        assert!(catalog.release_tab(lease.tab()));
        let allowed = catalog.plan_delete(&work, &owner("thread-a"), Actor::Person);
        let DeleteDecision::Allowed { storage, .. } = allowed else {
            panic!("expected an allowed delete");
        };
        assert_eq!(
            storage,
            DeleteStorage::AppOwned(StorageId::for_profile(&work))
        );
        assert_eq!(storage.storage_id(), Some(&StorageId::for_profile(&work)));
        assert_eq!(
            storage.resolve_under(Path::new("/tmp/profiles")),
            Some(PathBuf::from("/tmp/profiles").join(StorageId::for_profile(&work).as_str()))
        );
        assert_eq!(DeleteStorage::MemoryOnly.storage_id(), None);
        assert_eq!(
            DeleteStorage::MemoryOnly.resolve_under(Path::new("/tmp")),
            None
        );
        assert_eq!(
            catalog.plan_delete(&work, &owner("thread-a"), Actor::Agent),
            DeleteDecision::Denied {
                profile: work.clone(),
                reason: DeleteRefusal::PersistentNeedsPerson,
            }
        );
    }

    #[test]
    fn rename_and_remove_keep_the_id_storage_and_owner_rules() {
        let (mut catalog, work) = catalog_with_work();
        let storage = StorageId::for_profile(&work);
        assert_eq!(
            catalog.rename_named(&work, &owner("thread-b"), label("Nope")),
            Err(ProfileError::NotOwner)
        );
        catalog
            .rename_named(&work, &owner("thread-a"), label("Work notes"))
            .unwrap();
        let renamed = catalog.profile(&work).unwrap();
        assert_eq!(renamed.id(), &work);
        assert_eq!(renamed.label().as_str(), "Work notes");
        assert_eq!(
            renamed.storage(),
            Some(&PersistentStorage::AppOwned(storage))
        );
        assert_eq!(
            catalog.rename_named(
                &ProfileId::default_profile(),
                &OwnerId::app(),
                label("Nope")
            ),
            Err(ProfileError::LauncherProfile)
        );

        assert_eq!(
            catalog.remove_named(&work, &owner("thread-b")),
            Err(ProfileError::NotOwner)
        );
        let lease = catalog
            .assign_tab(tab("tab-1"), owner("thread-a"), &work)
            .unwrap();
        assert_eq!(
            catalog.remove_named(&work, &owner("thread-a")),
            Err(ProfileError::ProfileInUse)
        );
        assert!(catalog.release_tab(lease.tab()));
        catalog.remove_named(&work, &owner("thread-a")).unwrap();
        assert!(catalog.profile(&work).is_none());
        assert!(catalog.profile_owner(&work).is_none());
        assert!(catalog.profile(&ProfileId::default_profile()).is_some());
        assert_eq!(
            catalog.remove_named(&work, &owner("thread-a")),
            Err(ProfileError::NotOwner)
        );
    }

    #[test]
    fn an_agent_may_delete_only_its_idle_isolated_profile() {
        let mut catalog = ProfileCatalog::new();
        let isolated = id("isolated-agent");
        catalog
            .add_isolated(
                isolated.clone(),
                label("Agent tab"),
                owner("thread-a"),
                tab("tab-1"),
            )
            .unwrap();
        let lease = catalog
            .assign_tab(tab("tab-1"), owner("thread-a"), &isolated)
            .unwrap();
        assert!(matches!(
            catalog.plan_delete(&isolated, &owner("thread-a"), Actor::Agent),
            DeleteDecision::Denied {
                reason: DeleteRefusal::InUse { .. },
                ..
            }
        ));
        catalog.release_tab(lease.tab());
        assert_eq!(
            catalog.plan_delete(&isolated, &owner("thread-a"), Actor::Agent),
            DeleteDecision::Allowed {
                profile: isolated,
                storage: DeleteStorage::MemoryOnly,
            }
        );
    }

    #[test]
    fn the_catalog_bounds_profiles_and_refuses_duplicates() {
        let mut catalog = ProfileCatalog::new();
        for index in 0..(MAX_PROFILES - 1) {
            catalog
                .add_persistent(
                    id(&format!("p{index}")),
                    label("Profile"),
                    owner("thread-a"),
                )
                .unwrap();
        }
        assert_eq!(catalog.len(), MAX_PROFILES);
        assert_eq!(
            catalog.add_persistent(id("p0"), label("Again"), owner("thread-a")),
            Err(ProfileError::DuplicateProfile)
        );
        assert_eq!(
            catalog.add_persistent(id("p-extra"), label("Extra"), owner("thread-a")),
            Err(ProfileError::ProfileLimit)
        );
        assert_eq!(
            catalog.add_persistent(
                ProfileId::default_profile(),
                label("Default"),
                OwnerId::app()
            ),
            Err(ProfileError::LauncherProfile)
        );
    }

    #[test]
    fn clone_is_a_new_profile_not_a_moved_page() {
        let (catalog, work) = catalog_with_work();
        let plan = catalog
            .plan_clone(
                &ProfileId::default_profile(),
                id("clone"),
                label("Clone"),
                ImportConsent::Person,
            )
            .unwrap();
        assert_eq!(plan.source().as_str(), DEFAULT_PROFILE_ID);
        assert_eq!(plan.target().id().as_str(), "clone");
        assert_eq!(
            plan.target().storage(),
            &PersistentStorage::AppOwned(StorageId::for_profile(&id("clone")))
        );
        assert_eq!(plan.method(), CloneMethod::NewProfileNewPage);
        assert!(catalog.profile(&id("clone")).is_none());

        assert_eq!(
            catalog.plan_clone(
                &ProfileId::default_profile(),
                id("clone-2"),
                label("Clone"),
                ImportConsent::Agent
            ),
            Err(ProfileError::NeedsPerson)
        );
        assert_eq!(
            catalog.plan_clone(
                &ProfileId::default_profile(),
                ProfileId::default_profile(),
                label("Clone"),
                ImportConsent::Person
            ),
            Err(ProfileError::LauncherProfile)
        );
        assert_eq!(
            catalog.plan_clone(
                &ProfileId::default_profile(),
                work,
                label("Clone"),
                ImportConsent::Person
            ),
            Err(ProfileError::DuplicateProfile)
        );
    }

    #[test]
    fn origin_is_exact_and_normalized() {
        assert_eq!(
            origin("https://Example.COM:443"),
            origin("https://example.com")
        );
        assert_eq!(
            origin("http://example.com:80"),
            origin("http://example.com")
        );
        assert_eq!(
            origin("https://example.com:8443").as_str(),
            "https://example.com:8443"
        );
        assert_eq!(origin("https://[::1]:8443").as_str(), "https://[::1]:8443");
        assert_ne!(origin("https://example.com"), origin("http://example.com"));
        assert_ne!(
            origin("https://example.com"),
            origin("https://example.com:8443")
        );
        assert_ne!(
            origin("https://example.com"),
            origin("https://example.com.evil")
        );
        for bad in [
            "",
            "example.com",
            "https://",
            "https://example.com/",
            "https://example.com/path",
            "https://example.com?q=1",
            "https://example.com#fragment",
            "https://user@example.com",
            "https://user:pass@example.com",
            "https://example.com:0",
            "https://example.com:99999",
            "https://exa mple.com",
            "https://-bad.example",
            "https://bad..example",
            "https://example.com.",
        ] {
            assert!(Origin::parse(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn a_url_is_reduced_to_its_origin_but_userinfo_is_refused() {
        assert_eq!(
            Origin::from_url("https://example.com/a/b?q=1#fragment").unwrap(),
            origin("https://example.com")
        );
        assert_eq!(
            Origin::from_url("https://example.com:8443/a").unwrap(),
            origin("https://example.com:8443")
        );
        assert_eq!(
            Origin::from_url("https://example.com.evil/a").unwrap(),
            origin("https://example.com.evil")
        );
        assert_eq!(
            Origin::from_url("https://user:pass@example.com/a"),
            Err(OriginError::UserInfo)
        );
    }

    #[test]
    fn a_grant_is_for_one_exact_profile_and_origin() {
        let (catalog, work) = catalog_with_work();
        let target = DataTarget::new(work.clone(), origin("https://example.com"));
        let grant = Grant::person(work.clone(), origin("https://example.com"));
        let request = DataRequest::new(&target, Principal::Person, Capability::CookieMetadata);
        assert_eq!(grant.authorize(&catalog, &request), Ok(()));

        let other_target = DataTarget::new(id("other"), origin("https://example.com"));
        let other_profile =
            DataRequest::new(&other_target, Principal::Person, Capability::CookieMetadata);
        assert_eq!(
            grant.authorize(&catalog, &other_profile),
            Err(DataRefusal::UnknownProfile)
        );

        let other_origin_target = DataTarget::new(work.clone(), origin("https://example.com.evil"));
        let other_origin = DataRequest::new(
            &other_origin_target,
            Principal::Person,
            Capability::CookieMetadata,
        );
        assert_eq!(
            grant.authorize(&catalog, &other_origin),
            Err(DataRefusal::WrongOrigin)
        );

        let as_agent = DataRequest::new(&target, Principal::Agent, Capability::CookieMetadata);
        assert_eq!(
            grant.authorize(&catalog, &as_agent),
            Err(DataRefusal::WrongPrincipal)
        );
        assert_eq!(
            Grant::agent(
                work,
                origin("https://example.com"),
                [Capability::CookieClear]
            ),
            Err(DataRefusal::PersonOnly)
        );
    }

    #[test]
    fn the_catalog_refuses_a_grant_without_its_capability() {
        let (catalog, work) = catalog_with_work();
        let target = DataTarget::new(work.clone(), origin("https://example.com"));
        let grant = Grant::agent(
            work,
            origin("https://example.com"),
            [Capability::CookieMetadata, Capability::SiteDataSummary],
        )
        .unwrap();
        let metadata = DataRequest::new(&target, Principal::Agent, Capability::CookieMetadata);
        assert_eq!(grant.authorize(&catalog, &metadata), Ok(()));
        let clear = DataRequest::new(&target, Principal::Agent, Capability::CookieClear);
        assert_eq!(
            grant.authorize(&catalog, &clear),
            Err(DataRefusal::NotGranted)
        );
    }

    #[test]
    fn a_stale_lease_refuses_a_data_request() {
        let (mut catalog, work) = catalog_with_work();
        let default = ProfileId::default_profile();
        let old_lease = catalog
            .assign_tab(tab("tab-1"), owner("thread-a"), &default)
            .unwrap();
        let new_lease = catalog.switch_tab(&tab("tab-1"), &work).unwrap();
        let target = DataTarget::new(work.clone(), origin("https://example.com"));
        let grant = Grant::person(work, origin("https://example.com"));
        let old_request = DataRequest::new(&target, Principal::Person, Capability::CookieMetadata)
            .with_lease(&old_lease);
        assert_eq!(
            grant.authorize(&catalog, &old_request),
            Err(DataRefusal::StaleLease)
        );
        let new_request = DataRequest::new(&target, Principal::Person, Capability::CookieMetadata)
            .with_lease(&new_lease);
        assert_eq!(grant.authorize(&catalog, &new_request), Ok(()));
    }

    #[test]
    fn cookie_metadata_has_no_value_field() {
        let domain = CookieDomain::parse(".Example.COM").unwrap();
        assert_eq!(domain.as_str(), ".example.com");
        assert!(domain.include_subdomains());
        let cookie = CookieMeta {
            name: CookieName::parse("session").unwrap(),
            domain: Some(domain),
            path: Some(CookiePath::parse("/app").unwrap()),
            secure: true,
            http_only: true,
            session: true,
            expires: None,
            partitioned: true,
        };
        assert_eq!(cookie.name.as_str(), "session");
        assert_eq!(cookie.path.as_ref().unwrap().as_str(), "/app");
        assert!(CookieName::parse("bad name").is_err());
        assert!(CookieName::parse("bad;name").is_err());
        assert!(CookieDomain::parse("https://example.com").is_err());
        assert!(CookieDomain::parse("example.com/path").is_err());
        assert!(CookieDomain::parse("user@example.com").is_err());
        assert!(CookiePath::parse("app").is_err());
    }

    #[test]
    fn cookie_clear_is_one_exact_profile_and_origin() {
        let (_, work) = catalog_with_work();
        let target = DataTarget::new(work, origin("https://example.com"));
        let plan = CookieClearPlan::new(target.clone());
        assert_eq!(plan.target, target);
    }

    #[test]
    fn cookie_import_plans_are_person_only_and_targeted() {
        let (catalog, work) = catalog_with_work();
        let plan = CookieImportPlan::new(
            &catalog,
            CookieImportSource::Chrome,
            SourceProfileDirectory::parse("Default").unwrap(),
            work.clone(),
            ImportConsent::Person,
        )
        .unwrap();
        assert_eq!(plan.source(), CookieImportSource::Chrome);
        assert_eq!(plan.source_profile().as_str(), "Default");
        assert_eq!(plan.target(), &work);
        assert!(matches!(
            plan.target_storage(),
            PersistentStorage::AppOwned(_)
        ));
        assert_eq!(
            CookieImportPlan::new(
                &catalog,
                CookieImportSource::Chrome,
                SourceProfileDirectory::parse("Default").unwrap(),
                work,
                ImportConsent::Agent,
            ),
            Err(ProfileError::NeedsPerson)
        );
        for bad in ["../Default", "a/../b", "a\\b", ".", ".."] {
            assert!(SourceProfileDirectory::parse(bad).is_err(), "{bad}");
        }
        assert_eq!(
            CookieImportSource::parse("not-a-browser"),
            Err(ProfileError::InvalidSource)
        );
    }

    #[test]
    fn an_isolated_profile_cannot_be_an_import_target() {
        let mut catalog = ProfileCatalog::new();
        let isolated = id("isolated-import");
        catalog
            .add_isolated(
                isolated.clone(),
                label("Temporary"),
                owner("thread-a"),
                tab("tab-1"),
            )
            .unwrap();
        assert_eq!(
            CookieImportPlan::new(
                &catalog,
                CookieImportSource::Chrome,
                SourceProfileDirectory::parse("Default").unwrap(),
                isolated,
                ImportConsent::Person,
            ),
            Err(ProfileError::TargetMustBePersistent)
        );
    }

    #[test]
    fn an_import_result_has_counts_and_domains_only() {
        let result = CookieImportResult::new(
            2,
            1,
            [
                CookieDomain::parse("b.example").unwrap(),
                CookieDomain::parse("a.example").unwrap(),
                CookieDomain::parse("a.example").unwrap(),
            ],
        )
        .unwrap();
        assert_eq!(result.imported(), 2);
        assert_eq!(result.skipped(), 1);
        assert_eq!(
            result
                .skipped_domains()
                .iter()
                .map(CookieDomain::as_str)
                .collect::<Vec<_>>(),
            ["a.example", "b.example"]
        );
        let too_many = (0..65)
            .map(|index| CookieDomain::parse(&format!("d{index}.example")).unwrap())
            .collect::<Vec<_>>();
        assert_eq!(
            CookieImportResult::new(0, 65, too_many),
            Err(ProfileError::TooManySkippedDomains)
        );
    }

    #[test]
    fn site_data_summary_has_no_keys_or_values() {
        let mut catalog = ProfileCatalog::new();
        let lease = isolated_profile(&mut catalog, "iso-summary", "thread-a", "tab-summary");
        let target = DataTarget::new(lease.profile().clone(), origin("https://example.com"));
        let summary = SiteDataSummary {
            data: SiteDataType::LocalStorage,
            entries: 3,
            bytes: 42,
        };
        assert_eq!(summary.entries, 3);
        let clear = site_plan(
            &catalog,
            &lease,
            "https://example.com",
            SiteDataType::AllSiteData,
        )
        .unwrap();
        assert_eq!(clear.target(), &target);
        assert_eq!(clear.data(), SiteDataType::AllSiteData);
        assert_eq!(clear.storage_types(), SITE_DATA_CLEAR_TYPES);
    }

    #[test]
    fn site_data_reset_is_fixed_and_clears_only_two_exclusive_origins() {
        let mut catalog = ProfileCatalog::new();
        let profile_a = isolated_profile(&mut catalog, "iso-a", "thread-a", "tab-a");
        let profile_b = isolated_profile(&mut catalog, "iso-b", "thread-b", "tab-b");
        let earth = "https://earth.example";
        let mars = "https://mars.example:8443";
        let kinds = [
            "local_storage",
            "session_storage",
            "indexeddb",
            "cache_storage",
            "service_workers",
            "cookies",
            "http_cache",
            "password",
        ];
        let mut store = FakeSiteStore::default();
        for (profile, origin) in [
            ("iso-a", earth),
            ("iso-a", mars),
            ("iso-b", earth),
            ("iso-b", mars),
        ] {
            for kind in kinds {
                store.put(profile, origin, kind);
            }
        }

        let plan_a = site_plan(&catalog, &profile_a, earth, SiteDataType::AllSiteData).unwrap();
        assert_eq!(plan_a.target().profile().as_str(), "iso-a");
        assert_eq!(plan_a.target().origin().as_str(), earth);
        assert_eq!(plan_a.storage_types(), SITE_DATA_CLEAR_TYPES);
        for excluded in ["cookies", "file_systems", "shader_cache", "all"] {
            assert!(!plan_a.storage_types().contains(excluded));
        }
        for included in [
            "local_storage",
            "indexeddb",
            "service_workers",
            "cache_storage",
        ] {
            assert!(plan_a.storage_types().contains(included));
        }

        // Making a plan is inert: cancel changes nothing.
        assert_eq!(store.entries.len(), 32);
        assert!(store.has("iso-a", earth, "local_storage"));

        store.apply(&plan_a);
        for kind in [
            "local_storage",
            "session_storage",
            "indexeddb",
            "cache_storage",
            "service_workers",
        ] {
            assert!(!store.has("iso-a", earth, kind), "{kind}");
        }
        for kept in ["cookies", "http_cache", "password"] {
            assert!(store.has("iso-a", earth, kept), "{kept}");
        }
        assert!(store.has("iso-a", mars, "local_storage"));
        assert!(store.has("iso-b", earth, "local_storage"));
        assert!(store.has("iso-b", mars, "local_storage"));

        let plan_b = site_plan(&catalog, &profile_b, mars, SiteDataType::AllSiteData).unwrap();
        store.apply(&plan_b);
        for kind in [
            "local_storage",
            "session_storage",
            "indexeddb",
            "cache_storage",
            "service_workers",
        ] {
            assert!(!store.has("iso-b", mars, kind), "{kind}");
        }
        assert!(store.has("iso-b", earth, "local_storage"));
        assert!(store.has("iso-a", mars, "local_storage"));
    }

    #[test]
    fn site_data_reset_refuses_shared_foreign_stale_and_session_only_targets() {
        let (mut catalog, work) = catalog_with_work();
        let first = catalog
            .assign_tab(tab("tab-1"), owner("thread-a"), &work)
            .unwrap();
        let earth = "https://earth.example";
        assert!(site_plan(&catalog, &first, earth, SiteDataType::AllSiteData).is_ok());

        // Session storage alone has no origin-wide command.
        assert_eq!(
            site_plan(&catalog, &first, earth, SiteDataType::SessionStorage),
            Err(DataRefusal::NotClearable)
        );

        // A second live tab in the same named profile is a shared profile.
        let second = catalog
            .assign_tab(tab("tab-2"), owner("thread-a"), &work)
            .unwrap();
        assert_eq!(
            site_plan(&catalog, &second, earth, SiteDataType::AllSiteData),
            Err(DataRefusal::SharedProfile)
        );

        // The launcher/default profile is never a reset target.
        let launcher = catalog
            .assign_tab(
                tab("tab-3"),
                owner("thread-a"),
                &ProfileId::default_profile(),
            )
            .unwrap();
        assert_eq!(
            site_plan(&catalog, &launcher, earth, SiteDataType::AllSiteData),
            Err(DataRefusal::SharedProfile)
        );

        // A plan is one exact profile and origin; it cannot borrow another.
        catalog
            .add_persistent(id("other"), label("Other"), owner("thread-a"))
            .unwrap();
        let target_other = DataTarget::new(id("other"), origin(earth));
        let grant = Grant::person(work.clone(), origin(earth));
        let request = DataRequest::new(&target_other, Principal::Person, Capability::SiteDataClear)
            .with_lease(&first);
        assert_eq!(
            SiteDataClearPlan::new(&catalog, &grant, &request, SiteDataType::AllSiteData),
            Err(DataRefusal::WrongProfile)
        );
        let target_work = DataTarget::new(work.clone(), origin(earth));
        let other_origin =
            DataRequest::new(&target_work, Principal::Person, Capability::SiteDataClear)
                .with_lease(&first);
        let mars_grant = Grant::person(work.clone(), origin("https://mars.example"));
        assert_eq!(
            SiteDataClearPlan::new(
                &catalog,
                &mars_grant,
                &other_origin,
                SiteDataType::AllSiteData
            ),
            Err(DataRefusal::WrongOrigin)
        );

        // A person-only capability cannot be granted to an agent.
        assert_eq!(
            Grant::new(
                work.clone(),
                origin(earth),
                Principal::Agent,
                [Capability::SiteDataClear]
            ),
            Err(DataRefusal::PersonOnly)
        );

        let no_lease = DataRequest::new(&target_work, Principal::Person, Capability::SiteDataClear);
        assert_eq!(
            SiteDataClearPlan::new(
                &catalog,
                &Grant::person(work.clone(), origin(earth)),
                &no_lease,
                SiteDataType::AllSiteData
            ),
            Err(DataRefusal::MissingLease)
        );

        // A profile switch makes the old lease stale before any command.
        catalog.switch_tab(&tab("tab-1"), &id("other")).unwrap();
        assert_eq!(
            site_plan(&catalog, &first, earth, SiteDataType::AllSiteData),
            Err(DataRefusal::StaleLease)
        );
    }

    #[test]
    fn site_data_witness_refuses_navigation_selection_and_foreign_context() {
        let mut catalog = ProfileCatalog::new();
        let lease = isolated_profile(&mut catalog, "iso-witness", "thread-a", "tab-witness");
        let plan = site_plan(
            &catalog,
            &lease,
            "https://earth.example",
            SiteDataType::AllSiteData,
        )
        .unwrap();
        let target = plan.target().clone();
        let witness = SiteDataClearWitness::new(
            plan,
            7,
            8,
            "frame-1".to_owned(),
            12,
            "https://earth.example/a".to_owned(),
            3,
        );
        let live = SiteDataClearLive {
            lease: &lease,
            target: &target,
            page: 7,
            document: 8,
            frame: "frame-1",
            loads: 12,
            address: "https://earth.example/a",
            epoch: 3,
            selected: true,
            exclusive: true,
        };
        assert!(witness.matches(&live));

        for changed in [
            SiteDataClearLive {
                selected: false,
                ..live
            },
            SiteDataClearLive {
                exclusive: false,
                ..live
            },
            SiteDataClearLive { page: 9, ..live },
            SiteDataClearLive {
                document: 9,
                ..live
            },
            SiteDataClearLive { loads: 13, ..live },
            SiteDataClearLive {
                frame: "frame-2",
                ..live
            },
            SiteDataClearLive {
                address: "https://earth.example/b",
                ..live
            },
            SiteDataClearLive { epoch: 4, ..live },
        ] {
            assert!(!witness.matches(&changed));
        }

        let other_target = DataTarget::new(lease.profile().clone(), origin("https://mars.example"));
        assert!(!witness.matches(&SiteDataClearLive {
            target: &other_target,
            ..live
        }));
    }

    #[test]
    fn secret_handles_are_redacted_and_scoped() {
        let (_, work) = catalog_with_work();
        let site = origin("https://example.com");
        let secret = password_secret(&work, &site);
        assert!(secret.matches(&work, &site, SecretPurpose::Password));
        assert!(!secret.matches(&work, &site, SecretPurpose::ExtraHeader));
        assert!(!secret.matches(&id("other"), &site, SecretPurpose::Password));
        let text = format!("{secret:?}");
        assert!(text.contains("<redacted>"));
        assert!(!text.contains("credential-1"));
        let token_text = format!("{:?}", secret.handle());
        assert_eq!(token_text, "OpaqueToken(<redacted>)");
    }

    #[test]
    fn header_rules_stay_on_one_profile_and_origin() {
        let (_, work) = catalog_with_work();
        let first = origin("https://example.com");
        let second = origin("https://other.example");
        let name = HeaderName::parse("Authorization").unwrap();
        assert_eq!(name.as_str(), "authorization");
        let rule = HeaderRule::new(
            work.clone(),
            first.clone(),
            name.clone(),
            header_secret(&work, &first),
        )
        .unwrap();
        let mut rules = HeaderRuleSet::new();
        assert!(rules.is_empty());
        assert_eq!(rules.set(rule), Ok(None));
        assert_eq!(rules.len(), 1);
        assert_eq!(rules.matching(&work, &first).len(), 1);
        assert!(rules.matching(&work, &second).is_empty());
        assert!(rules.matching(&id("other"), &first).is_empty());

        let replacement = HeaderRule::new(
            work.clone(),
            first.clone(),
            name.clone(),
            header_secret(&work, &first),
        )
        .unwrap();
        assert!(rules.set(replacement).unwrap().is_some());
        assert_eq!(rules.len(), 1);
        assert!(rules.remove(&work, &first, &name));
        assert!(rules.is_empty());

        let other = HeaderRule::new(
            work.clone(),
            second.clone(),
            name.clone(),
            header_secret(&work, &second),
        )
        .unwrap();
        assert_eq!(rules.set(other), Ok(None));
        assert_eq!(rules.clear_origin(&work, &second), 1);
        assert!(rules.is_empty());
        let third = HeaderRule::new(
            work.clone(),
            first.clone(),
            name.clone(),
            header_secret(&work, &first),
        )
        .unwrap();
        assert_eq!(rules.set(third), Ok(None));
        assert_eq!(rules.clear_profile(&work), 1);
        assert!(rules.is_empty());
    }

    #[test]
    fn header_rules_are_bounded() {
        let (_, work) = catalog_with_work();
        let site = origin("https://example.com");
        let mut rules = HeaderRuleSet::new();
        for index in 0..MAX_HEADER_RULES {
            let name = HeaderName::parse(&format!("x-rule-{index}")).unwrap();
            let rule = HeaderRule::new(
                work.clone(),
                site.clone(),
                name,
                header_secret(&work, &site),
            )
            .unwrap();
            assert_eq!(rules.set(rule), Ok(None));
        }
        let extra = HeaderRule::new(
            work.clone(),
            site,
            HeaderName::parse("x-over-limit").unwrap(),
            header_secret(&work, &origin("https://example.com")),
        )
        .unwrap();
        assert_eq!(rules.set(extra), Err(HeaderError::TooManyRules));
        assert_eq!(rules.len(), MAX_HEADER_RULES);
    }

    #[test]
    fn header_names_refuse_framing_and_cookie_headers() {
        for name in [
            "Host",
            "Connection",
            "Content-Length",
            "Set-Cookie",
            "Cookie",
        ] {
            assert_eq!(
                HeaderName::parse(name),
                Err(HeaderError::ForbiddenName),
                "{name}"
            );
        }
        assert_eq!(HeaderName::parse("bad header"), Err(HeaderError::Name));
        assert!(HeaderName::parse("X-Trace").is_ok());
    }

    #[test]
    fn header_rules_refuse_a_secret_from_another_scope() {
        let (_, work) = catalog_with_work();
        let first = origin("https://example.com");
        let second = origin("https://other.example");
        let name = HeaderName::parse("x-test").unwrap();
        assert_eq!(
            HeaderRule::new(
                work.clone(),
                first.clone(),
                name.clone(),
                password_secret(&work, &first),
            ),
            Err(HeaderError::WrongSecretPurpose)
        );
        assert_eq!(
            HeaderRule::new(work, first, name, header_secret(&id("other"), &second)),
            Err(HeaderError::WrongSecretScope)
        );
    }

    #[test]
    fn password_requests_are_person_only_and_scope_exact() {
        let (mut catalog, work) = catalog_with_work();
        let site = origin("https://example.com");
        let lease = catalog
            .assign_tab(tab("tab-1"), owner("thread-a"), &work)
            .unwrap();
        let field =
            PasswordFieldRef::for_lease(&lease, site.clone(), document("doc-1"), token("field-1"));
        assert!(field.matches_lease(&lease));
        let credential = password_secret(&work, &site);
        let fill =
            PasswordRequest::fill(field.clone(), credential.clone(), Principal::Person).unwrap();
        assert_eq!(fill.action(), PasswordAction::Fill);
        assert_eq!(fill.principal(), Principal::Person);
        assert_eq!(fill.field(), Some(&field));
        assert_eq!(fill.authorize(&catalog), Ok(()));
        let debug = format!("{fill:?}");
        assert!(!debug.contains("field-1"));
        assert!(!debug.contains("credential-1"));

        assert_eq!(
            PasswordRequest::list(
                DataTarget::new(work.clone(), site.clone()),
                Principal::Agent
            ),
            Err(PasswordError::PersonOnly)
        );
        assert_eq!(
            PasswordRequest::fill(field.clone(), credential.clone(), Principal::Agent),
            Err(PasswordError::PersonOnly)
        );

        let other_site = origin("https://other.example");
        let other_field =
            PasswordFieldRef::for_lease(&lease, other_site, document("doc-1"), token("field-2"));
        assert_eq!(
            PasswordRequest::fill(other_field, credential, Principal::Person),
            Err(PasswordError::WrongScope)
        );
        assert_eq!(
            PasswordRequest::save(
                DataTarget::new(work.clone(), site.clone()),
                header_secret(&work, &site),
                Principal::Person,
            ),
            Err(PasswordError::WrongSecretPurpose)
        );
        assert!(PasswordRequest::never_save(
            DataTarget::new(work.clone(), site.clone()),
            Principal::Person
        )
        .is_ok());

        let switched = catalog.switch_tab(&tab("tab-1"), &work).unwrap();
        assert!(!field.matches_lease(&switched));
        assert_eq!(fill.authorize(&catalog), Err(PasswordError::StaleField));
        let unknown =
            PasswordRequest::never_save(DataTarget::new(id("missing"), site), Principal::Person)
                .unwrap();
        assert_eq!(
            unknown.authorize(&catalog),
            Err(PasswordError::UnknownProfile)
        );
    }

    #[test]
    fn file_handles_keep_the_chooser_owner() {
        let file = FileRef::new(
            owner("thread-a"),
            Some(tab("tab-1")),
            FilePurpose::ImportSource,
            token("file-1"),
        );
        assert!(file.belongs_to(
            &owner("thread-a"),
            Some(&tab("tab-1")),
            FilePurpose::ImportSource
        ));
        assert!(!file.belongs_to(
            &owner("thread-a"),
            Some(&tab("tab-2")),
            FilePurpose::ImportSource
        ));
        let debug = format!("{file:?}");
        assert!(debug.contains("<redacted>"));
        assert!(!debug.contains("file-1"));
    }
}

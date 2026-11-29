//! The persisted list of named Browser profiles (the durable part of ENV-01).
//!
//! This file is metadata, not browser data: it records only an app-minted
//! [`ProfileId`], its bounded display [`ProfileLabel`] and its [`OwnerId`]. The
//! directory name is derived deterministically from the id by
//! [`StorageId::for_profile`] when the catalog is rebuilt, so no path is ever
//! stored or accepted here. Cookies, site contents, passwords, downloads and
//! profile archives have no representation in this format.
//!
//! There are two files directly under the app's canonical profile root:
//! `browser-profiles-v1.json` for the named list and
//! `browser-profile-selections-v1.json` for one selected profile per
//! conversation, which the app uses as that conversation's explicit default
//! for newly created tabs. The root and both files must be owned by the
//! current user;
//! each file must be an ordinary owner-only file. Writes go through
//! [`crate::private_file::write`], which creates a new owner-only file and
//! renames it into place. Reads refuse a symlink, a non-file, another owner's
//! file or a file with group/other access, and are size-bounded.
//!
//! Only persistent custom profiles are stored. The existing launcher profile
//! is always [`ProfileCatalog::new`]'s built-in default and is never written
//! here. Isolated profiles are runtime-only and are never written here either.
//! [`load_into`] adds named profiles to the existing catalog and opens no CEF
//! context; [`save_from`] walks the catalog and writes only its named
//! persistent entries.
//!
//! The split follows T3 Code's `ServerBrowserContexts` (commit
//! `46c0db9b2753a4b3501c039be16ff0bac8d86000`, MIT; notice
//! `docs/third-party/t3-code-MIT.txt`): one persistent directory is derived
//! from the profile id, the default and incognito profiles are not persisted as
//! custom profiles, and profile metadata is kept apart from the browser data.
//! It also follows Orca's `browser-session-registry.ts` and
//! `browser-profile-scope.ts` (commit `1d0435cbba5ac4665fe71b2db2e3486fb2920005`,
//! MIT; https://github.com/stablyai/orca/blob/1d0435cbba5ac4665fe71b2db2e3486fb2920005/LICENSE)
//! in keeping the profile owner beside the profile and treating an unknown or
//! unowned profile as refused rather than falling back to the default. No source
//! text is copied.

use std::collections::BTreeSet;
use std::io::Read as _;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::browser_data::{
    BrowserProfile, OwnerId, PersistentStorage, ProfileCatalog, ProfileError, ProfileId,
    ProfileLabel, StorageId, MAX_PROFILES, MAX_PROFILE_LABEL_BYTES,
};
use crate::private_file;

/// The schema this file speaks.
pub const VERSION: u32 = 1;
/// The one metadata file under the app's canonical profile root.
pub const FILE_NAME: &str = "browser-profiles-v1.json";
/// The per-conversation selected named profile. Same owner-checked root and
/// same private-file write path as the profile list.
pub const SELECTION_FILE_NAME: &str = "browser-profile-selections-v1.json";
/// A small bound: at most 23 names of at most 64/48/128 bytes each.
const MAX_FILE_BYTES: u64 = 64 * 1024;
/// A bound on conversations with one private selection.
const MAX_SELECTIONS: usize = 128;

/// One named profile as it travels between the catalog and the file.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NamedProfile {
    id: ProfileId,
    label: ProfileLabel,
    owner: OwnerId,
}

impl NamedProfile {
    pub fn new(id: ProfileId, label: ProfileLabel, owner: OwnerId) -> Self {
        Self { id, label, owner }
    }

    pub fn id(&self) -> &ProfileId {
        &self.id
    }

    pub fn label(&self) -> &ProfileLabel {
        &self.label
    }

    pub fn owner(&self) -> &OwnerId {
        &self.owner
    }
}

/// One conversation's selected named profile. This is the only durable
/// selection the controller writes; tab references stay with the Browser tab
/// lifetime.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NamedSelection {
    owner: OwnerId,
    profile: ProfileId,
}

impl NamedSelection {
    pub fn new(owner: OwnerId, profile: ProfileId) -> Self {
        Self { owner, profile }
    }

    pub fn owner(&self) -> &OwnerId {
        &self.owner
    }

    pub fn profile(&self) -> &ProfileId {
        &self.profile
    }
}

/// Why the named-profile file could not be read or written. No variant carries
/// a path or profile contents.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CatalogFileError {
    RootUnavailable,
    RootNotDirectory,
    RootNotOwned,
    FileNotRegular,
    FileNotOwned,
    FileNotPrivate,
    FileTooLarge,
    ReadFailed,
    WriteFailed,
    InvalidJson,
    UnsupportedVersion(u32),
    TooManyProfiles,
    DuplicateProfile,
    TooManySelections,
    DuplicateSelection,
    InvalidProfile(ProfileError),
}

impl std::fmt::Display for CatalogFileError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::RootUnavailable => write!(f, "the browser profile directory isn't available"),
            Self::RootNotDirectory => write!(f, "the browser profile path isn't a directory"),
            Self::RootNotOwned => {
                write!(f, "the browser profile directory belongs to another user")
            }
            Self::FileNotRegular => write!(f, "the browser profile file isn't an ordinary file"),
            Self::FileNotOwned => write!(f, "the browser profile file belongs to another user"),
            Self::FileNotPrivate => write!(f, "the browser profile file isn't owner-only"),
            Self::FileTooLarge => write!(f, "the browser profile file is too large"),
            Self::ReadFailed => write!(f, "the browser profile file couldn't be read"),
            Self::WriteFailed => write!(f, "the browser profile file couldn't be written"),
            Self::InvalidJson => write!(f, "the browser profile file isn't valid metadata"),
            Self::UnsupportedVersion(version) => {
                write!(
                    f,
                    "browser profile metadata version {version} isn't supported"
                )
            }
            Self::TooManyProfiles => write!(f, "there are too many browser profiles"),
            Self::DuplicateProfile => write!(f, "a browser profile id appears twice"),
            Self::TooManySelections => write!(f, "there are too many browser profile selections"),
            Self::DuplicateSelection => write!(f, "a browser profile owner has two selections"),
            Self::InvalidProfile(error) => {
                write!(f, "a browser profile record is invalid: {error:?}")
            }
        }
    }
}

impl std::error::Error for CatalogFileError {}

/// Reads the named profiles under `root`. A missing file is a fresh catalog,
/// not an error. This opens no CEF context and makes no directory or file.
pub fn load(root: &Path) -> Result<Vec<NamedProfile>, CatalogFileError> {
    let root = checked_root(root)?;
    let Some(bytes) = read_private(&root.join(FILE_NAME))? else {
        return Ok(Vec::new());
    };
    let stored: StoredFile =
        serde_json::from_slice(&bytes).map_err(|_| CatalogFileError::InvalidJson)?;
    if stored.version != VERSION {
        return Err(CatalogFileError::UnsupportedVersion(stored.version));
    }
    if stored.profiles.len() > MAX_PROFILES.saturating_sub(1) {
        return Err(CatalogFileError::TooManyProfiles);
    }
    let mut seen = BTreeSet::new();
    let mut named = Vec::with_capacity(stored.profiles.len());
    for record in stored.profiles {
        let id = ProfileId::parse(&record.id).map_err(CatalogFileError::InvalidProfile)?;
        if id.is_default() {
            return Err(CatalogFileError::InvalidProfile(
                ProfileError::LauncherProfile,
            ));
        }
        if !seen.insert(id.clone()) {
            return Err(CatalogFileError::DuplicateProfile);
        }
        let label = ProfileLabel::parse(&record.label).map_err(CatalogFileError::InvalidProfile)?;
        if label.as_str().len() > MAX_PROFILE_LABEL_BYTES {
            return Err(CatalogFileError::InvalidProfile(ProfileError::LabelTooLong));
        }
        let owner = OwnerId::parse(&record.owner).map_err(CatalogFileError::InvalidProfile)?;
        // The storage name is derived only from the id; checking it here keeps
        // the persisted id inside the same single-component namespace the
        // context factory will later require.
        let storage = StorageId::for_profile(&id);
        StorageId::parse(storage.as_str())
            .map_err(|_| CatalogFileError::InvalidProfile(ProfileError::InvalidStorage))?;
        named.push(NamedProfile { id, label, owner });
    }
    named.sort_by(|left, right| left.id.cmp(&right.id));
    Ok(named)
}

/// Writes exactly the named profiles given, in id order. The default and
/// isolated profiles are not this function's callers' to add; it refuses the
/// default id and duplicate ids. Only [`crate::private_file::write`] touches
/// the filesystem, so the file is owner-only from its first byte.
pub fn save(root: &Path, profiles: &[NamedProfile]) -> Result<(), CatalogFileError> {
    let root = checked_root(root)?;
    let stored = stored_profiles(profiles)?;
    let file = StoredFile {
        version: VERSION,
        profiles: stored,
    };
    let mut bytes = serde_json::to_vec_pretty(&file).map_err(|_| CatalogFileError::WriteFailed)?;
    bytes.push(b'\n');
    private_file::write(&root.join(FILE_NAME), &bytes).map_err(|_| CatalogFileError::WriteFailed)
}

/// Adds the file's named profiles to an existing catalog without opening any
/// CEF context. The existing default, any isolated profiles and any tab leases
/// stay; the change is applied to a copy first, so an invalid file adds none.
pub fn load_into(root: &Path, catalog: &mut ProfileCatalog) -> Result<usize, CatalogFileError> {
    let named = load(root)?;
    if catalog.len().saturating_add(named.len()) > MAX_PROFILES {
        return Err(CatalogFileError::TooManyProfiles);
    }
    let mut next = catalog.clone();
    for profile in &named {
        next.add_persistent(
            profile.id.clone(),
            profile.label.clone(),
            profile.owner.clone(),
        )
        .map_err(|error| match error {
            ProfileError::DuplicateProfile => CatalogFileError::DuplicateProfile,
            other => CatalogFileError::InvalidProfile(other),
        })?;
    }
    *catalog = next;
    Ok(named.len())
}

/// Writes the catalog's named persistent profiles, skipping the launcher and
/// every isolated profile. Ownership comes from the catalog itself.
pub fn save_from(root: &Path, catalog: &ProfileCatalog) -> Result<(), CatalogFileError> {
    let mut named = Vec::new();
    for profile in catalog.profiles() {
        let BrowserProfile::Persistent(persistent) = profile else {
            continue;
        };
        if matches!(persistent.storage(), PersistentStorage::Launcher) {
            continue;
        }
        let owner = catalog
            .profile_owner(profile.id())
            .ok_or(CatalogFileError::InvalidProfile(
                ProfileError::UnknownProfile,
            ))?;
        named.push(NamedProfile {
            id: profile.id().clone(),
            label: persistent.label().clone(),
            owner: owner.clone(),
        });
    }
    save(root, &named)
}

/// Reads each conversation's selected named profile. A missing file is an
/// empty selection map; this opens no context and creates nothing.
pub fn load_selections(root: &Path) -> Result<Vec<NamedSelection>, CatalogFileError> {
    let root = checked_root(root)?;
    let Some(bytes) = read_private(&root.join(SELECTION_FILE_NAME))? else {
        return Ok(Vec::new());
    };
    let stored: StoredSelections =
        serde_json::from_slice(&bytes).map_err(|_| CatalogFileError::InvalidJson)?;
    if stored.version != VERSION {
        return Err(CatalogFileError::UnsupportedVersion(stored.version));
    }
    if stored.selections.len() > MAX_SELECTIONS {
        return Err(CatalogFileError::TooManySelections);
    }
    let mut seen = BTreeSet::new();
    let mut selections = Vec::with_capacity(stored.selections.len());
    for record in stored.selections {
        let owner = OwnerId::parse(&record.owner).map_err(CatalogFileError::InvalidProfile)?;
        let profile =
            ProfileId::parse(&record.profile).map_err(CatalogFileError::InvalidProfile)?;
        if profile.is_default() {
            return Err(CatalogFileError::InvalidProfile(
                ProfileError::LauncherProfile,
            ));
        }
        if !seen.insert(owner.clone()) {
            return Err(CatalogFileError::DuplicateSelection);
        }
        selections.push(NamedSelection { owner, profile });
    }
    selections.sort_by(|left, right| left.owner.cmp(&right.owner));
    Ok(selections)
}

/// Writes one exact selected profile per conversation, in owner order.
pub fn save_selections(root: &Path, selections: &[NamedSelection]) -> Result<(), CatalogFileError> {
    let root = checked_root(root)?;
    let stored = stored_selections(selections)?;
    let file = StoredSelections {
        version: VERSION,
        selections: stored,
    };
    let mut bytes = serde_json::to_vec_pretty(&file).map_err(|_| CatalogFileError::WriteFailed)?;
    bytes.push(b'\n');
    private_file::write(&root.join(SELECTION_FILE_NAME), &bytes)
        .map_err(|_| CatalogFileError::WriteFailed)
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct StoredFile {
    version: u32,
    profiles: Vec<StoredProfile>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct StoredProfile {
    id: String,
    label: String,
    owner: String,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct StoredSelections {
    version: u32,
    selections: Vec<StoredSelection>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct StoredSelection {
    owner: String,
    profile: String,
}

fn stored_profiles(profiles: &[NamedProfile]) -> Result<Vec<StoredProfile>, CatalogFileError> {
    if profiles.len() > MAX_PROFILES.saturating_sub(1) {
        return Err(CatalogFileError::TooManyProfiles);
    }
    let mut seen = BTreeSet::new();
    let mut stored = Vec::with_capacity(profiles.len());
    for profile in profiles {
        if profile.id.is_default() {
            return Err(CatalogFileError::InvalidProfile(
                ProfileError::LauncherProfile,
            ));
        }
        if !seen.insert(profile.id.clone()) {
            return Err(CatalogFileError::DuplicateProfile);
        }
        stored.push(StoredProfile {
            id: profile.id.as_str().to_owned(),
            label: profile.label.as_str().to_owned(),
            owner: profile.owner.as_str().to_owned(),
        });
    }
    stored.sort_by(|left, right| left.id.cmp(&right.id));
    Ok(stored)
}

fn stored_selections(
    selections: &[NamedSelection],
) -> Result<Vec<StoredSelection>, CatalogFileError> {
    if selections.len() > MAX_SELECTIONS {
        return Err(CatalogFileError::TooManySelections);
    }
    let mut seen = BTreeSet::new();
    let mut stored = Vec::with_capacity(selections.len());
    for selection in selections {
        if selection.profile.is_default() {
            return Err(CatalogFileError::InvalidProfile(
                ProfileError::LauncherProfile,
            ));
        }
        if !seen.insert(selection.owner.clone()) {
            return Err(CatalogFileError::DuplicateSelection);
        }
        stored.push(StoredSelection {
            owner: selection.owner.as_str().to_owned(),
            profile: selection.profile.as_str().to_owned(),
        });
    }
    stored.sort_by(|left, right| left.owner.cmp(&right.owner));
    Ok(stored)
}

fn checked_root(root: &Path) -> Result<PathBuf, CatalogFileError> {
    let metadata =
        std::fs::symlink_metadata(root).map_err(|_| CatalogFileError::RootUnavailable)?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err(CatalogFileError::RootNotDirectory);
    }
    if !current_user_owns(&metadata) {
        return Err(CatalogFileError::RootNotOwned);
    }
    let canonical = std::fs::canonicalize(root).map_err(|_| CatalogFileError::RootUnavailable)?;
    let metadata = std::fs::metadata(&canonical).map_err(|_| CatalogFileError::RootUnavailable)?;
    if !metadata.is_dir() {
        return Err(CatalogFileError::RootNotDirectory);
    }
    if !current_user_owns(&metadata) {
        return Err(CatalogFileError::RootNotOwned);
    }
    Ok(canonical)
}

fn read_private(path: &Path) -> Result<Option<Vec<u8>>, CatalogFileError> {
    let link = match std::fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(CatalogFileError::ReadFailed),
    };
    if link.file_type().is_symlink() || !link.is_file() {
        return Err(CatalogFileError::FileNotRegular);
    }
    if !current_user_owns(&link) {
        return Err(CatalogFileError::FileNotOwned);
    }
    if !owner_only(&link) {
        return Err(CatalogFileError::FileNotPrivate);
    }
    if link.len() > MAX_FILE_BYTES {
        return Err(CatalogFileError::FileTooLarge);
    }

    let file = match private_file::open_private(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(CatalogFileError::ReadFailed),
    };
    let metadata = file.metadata().map_err(|_| CatalogFileError::ReadFailed)?;
    if !metadata.is_file() {
        return Err(CatalogFileError::FileNotRegular);
    }
    if !current_user_owns(&metadata) {
        return Err(CatalogFileError::FileNotOwned);
    }
    if !owner_only(&metadata) {
        return Err(CatalogFileError::FileNotPrivate);
    }
    if metadata.len() > MAX_FILE_BYTES {
        return Err(CatalogFileError::FileTooLarge);
    }
    let mut bytes = Vec::new();
    let mut reader = file.take(MAX_FILE_BYTES + 1);
    reader
        .read_to_end(&mut bytes)
        .map_err(|_| CatalogFileError::ReadFailed)?;
    if bytes.len() as u64 > MAX_FILE_BYTES {
        return Err(CatalogFileError::FileTooLarge);
    }
    Ok(Some(bytes))
}

#[cfg(unix)]
fn current_user_owns(metadata: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt as _;
    // SAFETY: geteuid has no preconditions and always returns the effective
    // user id of this process.
    metadata.uid() == unsafe { libc::geteuid() }
}

#[cfg(not(unix))]
fn current_user_owns(_metadata: &std::fs::Metadata) -> bool {
    true
}

#[cfg(unix)]
fn owner_only(metadata: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt as _;
    metadata.mode() & 0o077 == 0
}

#[cfg(not(unix))]
fn owner_only(_metadata: &std::fs::Metadata) -> bool {
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::browser_data::{PersistentStorage, ProfileId, TabId};
    use std::sync::atomic::{AtomicU64, Ordering};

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
                "tb-browser-profile-file-{name}-{}-{}",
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

    fn write_metadata(root: &Path, text: &str) {
        private_file::write(&root.join(FILE_NAME), text.as_bytes()).unwrap();
    }

    #[cfg(unix)]
    fn mode(path: &Path) -> u32 {
        use std::os::unix::fs::PermissionsExt as _;
        std::fs::metadata(path).unwrap().permissions().mode() & 0o777
    }

    #[test]
    fn named_profiles_round_trip_without_default_or_isolated() {
        let root = TempRoot::new("round-trip");
        let mut catalog = ProfileCatalog::new();
        let work = profile("work");
        catalog
            .add_persistent(work.clone(), label("Mike's Work"), owner("thread-a"))
            .unwrap();
        let shared = profile("shared");
        catalog
            .add_persistent(shared.clone(), label("Shared"), owner("app"))
            .unwrap();
        let isolated = profile("isolated");
        catalog
            .add_isolated(
                isolated.clone(),
                label("Temporary"),
                owner("thread-a"),
                tab("tab-a"),
            )
            .unwrap();

        save_from(root.path(), &catalog).unwrap();
        let file = root.path().join(FILE_NAME);
        #[cfg(unix)]
        assert_eq!(mode(&file), 0o600);

        let mut restored = ProfileCatalog::new();
        let runtime = profile("runtime");
        restored
            .add_isolated(
                runtime.clone(),
                label("Runtime"),
                owner("thread-a"),
                tab("tab-runtime"),
            )
            .unwrap();
        assert_eq!(load_into(root.path(), &mut restored).unwrap(), 2);
        assert_eq!(
            restored.profile(&work).unwrap().label().as_str(),
            "Mike's Work"
        );
        assert_eq!(restored.profile_owner(&work).unwrap().as_str(), "thread-a");
        let BrowserProfile::Persistent(persistent) = restored.profile(&work).unwrap() else {
            panic!("the named profile isn't persistent");
        };
        assert_eq!(
            persistent.storage(),
            &PersistentStorage::AppOwned(StorageId::for_profile(&work))
        );
        assert_eq!(restored.profile_owner(&shared).unwrap().as_str(), "app");
        assert!(restored.profile(&isolated).is_none());
        assert!(restored.profile(&runtime).is_some());
        assert_eq!(restored.default_profile().label().as_str(), "Default");
        assert_eq!(
            restored
                .profile_owner(&ProfileId::default_profile())
                .unwrap()
                .as_str(),
            "app"
        );

        let mut duplicate = ProfileCatalog::new();
        duplicate
            .add_persistent(work.clone(), label("Already Here"), owner("thread-a"))
            .unwrap();
        assert_eq!(
            load_into(root.path(), &mut duplicate).unwrap_err(),
            CatalogFileError::DuplicateProfile
        );
        assert_eq!(
            duplicate.profile(&work).unwrap().label().as_str(),
            "Already Here"
        );
    }

    #[test]
    fn private_selections_round_trip_by_exact_owner_and_profile() {
        let root = TempRoot::new("selections");
        let selections = [
            NamedSelection::new(owner("thread-b"), profile("shared")),
            NamedSelection::new(owner("thread-a"), profile("work")),
        ];
        save_selections(root.path(), &selections).unwrap();
        #[cfg(unix)]
        assert_eq!(mode(&root.path().join(SELECTION_FILE_NAME)), 0o600);
        let loaded = load_selections(root.path()).unwrap();
        assert_eq!(loaded.len(), 2);
        assert_eq!(loaded[0].owner().as_str(), "thread-a");
        assert_eq!(loaded[0].profile().as_str(), "work");
        assert_eq!(loaded[1].owner().as_str(), "thread-b");
        assert_eq!(loaded[1].profile().as_str(), "shared");
        assert!(load_selections(TempRoot::new("no-selections").path())
            .unwrap()
            .is_empty());
    }

    #[test]
    fn duplicate_or_default_selections_are_refused() {
        let root = TempRoot::new("bad-selections");
        let duplicate = [
            NamedSelection::new(owner("thread-a"), profile("one")),
            NamedSelection::new(owner("thread-a"), profile("two")),
        ];
        assert_eq!(
            save_selections(root.path(), &duplicate).unwrap_err(),
            CatalogFileError::DuplicateSelection
        );
        private_file::write(
            &root.path().join(SELECTION_FILE_NAME),
            br#"{"version":1,"selections":[{"owner":"thread-a","profile":"default"}]}"#,
        )
        .unwrap();
        assert_eq!(
            load_selections(root.path()).unwrap_err(),
            CatalogFileError::InvalidProfile(ProfileError::LauncherProfile)
        );
    }

    #[test]
    fn a_missing_file_is_an_empty_catalog_and_creates_nothing() {
        let root = TempRoot::new("missing");
        assert!(load(root.path()).unwrap().is_empty());
        assert!(!root.path().join(FILE_NAME).exists());
    }

    #[test]
    fn duplicate_default_and_oversized_records_are_refused() {
        let root = TempRoot::new("invalid");
        let duplicate = [
            NamedProfile::new(profile("one"), label("One"), owner("app")),
            NamedProfile::new(profile("one"), label("Other"), owner("app")),
        ];
        assert_eq!(
            save(root.path(), &duplicate).unwrap_err(),
            CatalogFileError::DuplicateProfile
        );

        write_metadata(root.path(), r#"{"version":2,"profiles":[]}"#);
        assert_eq!(
            load(root.path()).unwrap_err(),
            CatalogFileError::UnsupportedVersion(2)
        );

        write_metadata(
            root.path(),
            r#"{"version":1,"profiles":[{"id":"default","label":"D","owner":"app"}]}"#,
        );
        assert_eq!(
            load(root.path()).unwrap_err(),
            CatalogFileError::InvalidProfile(ProfileError::LauncherProfile)
        );

        let long = "a".repeat(MAX_PROFILE_LABEL_BYTES + 1);
        write_metadata(
            root.path(),
            &format!(
                r#"{{"version":1,"profiles":[{{"id":"long","label":"{long}","owner":"app"}}]}}"#
            ),
        );
        assert_eq!(
            load(root.path()).unwrap_err(),
            CatalogFileError::InvalidProfile(ProfileError::LabelTooLong)
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_symlinked_metadata_file_is_refused() {
        let root = TempRoot::new("symlink");
        let target = root.path().join("a-real-file");
        private_file::write(&target, b"{}").unwrap();
        std::os::unix::fs::symlink(&target, root.path().join(FILE_NAME)).unwrap();
        assert_eq!(
            load(root.path()).unwrap_err(),
            CatalogFileError::FileNotRegular
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_shared_metadata_file_is_refused() {
        use std::os::unix::fs::PermissionsExt as _;
        let root = TempRoot::new("shared-file");
        write_metadata(root.path(), r#"{"version":1,"profiles":[]}"#);
        std::fs::set_permissions(
            root.path().join(FILE_NAME),
            std::fs::Permissions::from_mode(0o644),
        )
        .unwrap();
        assert_eq!(
            load(root.path()).unwrap_err(),
            CatalogFileError::FileNotPrivate
        );
    }
}

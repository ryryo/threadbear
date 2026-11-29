//! The product connection between the Browser tab and the profile contexts.
//!
//! [`ProfileHost`] owns the app's one `ProfileCatalog`, its `BrowserContexts`
//! and the pinned `CefProfileFactory`. It does not route tabs or draw anything:
//! the parent chooses a [`ProfileSelection`] and calls [`ProfileHost::open_page`],
//! then drops the returned page when the tab closes. The `ProfileContext` held
//! by that page releases the catalog lease and the context seam's reference
//! from `Drop`, after `PanelPage` has ended its CEF browser.
//!
//! Only the Browser tab uses this seam. [`PanelPage::open`] with
//! `Kind::Browser` keeps its existing process-local, in-memory context; a page
//! opened here must select a persistent app-owned profile or an isolated
//! profile for this tab. A launcher profile is refused, so there is no second
//! default context. Patch pages, the Convex dashboard and sealed previews stay
//! in their existing code paths and cannot be given one of these contexts.
//!
//! A selected profile must exist in this catalog, belong to the app or to the
//! same owner as the tab, and its lease must be the tab's current binding. A
//! tab that already has a lease is refused rather than silently switched: the
//! parent closes the old page first, which releases the old lease and context.
//! Any failure returns an error; nothing falls back to `browser_context()`, the
//! CEF global context or a shared context.
//!
//! The root is the canonical `web_runtime::Layout::profile()` directory, which
//! `mac/host.rs` also passes to CEF as `root_cache_path`. The existing
//! owner-only profile directory setup is reused; this module does not create,
//! delete or inspect user data, cookies, credentials or ordinary browser
//! files. Until a real signed CEF test with disposable roots proves named
//! profile isolation, callers must not enable this product path against the
//! user's real profile.
//!
//! Named profiles persist only as an app-minted id, bounded label and owner in
//! `browser_profile_catalog_file`'s one versioned owner-only file. The launcher
//! and isolated profiles are not stored there. [`ProfileHost::load_named_profiles`]
//! rebuilds the catalog without opening contexts; the parent calls it once at
//! startup. [`ProfileHost::save_named_profiles`] writes after a person changes
//! the named list.

use std::cell::RefCell;
use std::fmt;
use std::path::Path;
use std::rc::Rc;
use std::sync::Arc;

use cef::RequestContext;
use futures::channel::mpsc;
use threadbear_core::browser_data::{
    BrowserProfile, Capability, DataRefusal, DataRequest, DataTarget, Grant, Origin, OwnerId,
    PersistentStorage, Principal, ProfileCatalog, ProfileError, ProfileId, ProfileLabel,
    ProfileLease, SiteDataClearPlan, SiteDataType, TabId,
};
use threadbear_core::browser_profile_catalog_file::{self, CatalogFileError};

use super::browser_contexts::{
    BrowserContexts, ContextError, ContextReady, ContextRoot, PathError,
};
use super::cef_profile_factory::CefProfileFactory;
use super::file_attachment::FileAttachmentHost;
use super::PanelPage;
use crate::panel_rules::{Event, Kind};

/// What the parent selected for one Browser tab. All three identities are
/// app-minted; a profile id is never a path or a client-supplied string.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProfileSelection {
    pub tab: TabId,
    pub owner: OwnerId,
    pub profile: ProfileId,
}

impl ProfileSelection {
    pub fn new(tab: TabId, owner: OwnerId, profile: ProfileId) -> Self {
        Self {
            tab,
            owner,
            profile,
        }
    }
}

/// Why a Browser profile page could not be opened. No variant carries a path.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ProfileHostError {
    RootUnavailable,
    RootNotDirectory,
    RuntimeNotReady,
    Catalog(ProfileError),
    Metadata(CatalogFileError),
    UnknownProfile,
    NotOwner,
    DefaultProfile,
    TabInUse,
    LeaseStale,
    IsolatedTabMismatch,
    ContextCreationFailed,
    ContextNotReady,
    Page(String),
}

impl fmt::Display for ProfileHostError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::RootUnavailable => write!(f, "the browser profile root is not available"),
            Self::RootNotDirectory => write!(f, "the browser profile root is not a directory"),
            Self::RuntimeNotReady => write!(f, "the web runtime isn't running"),
            Self::Catalog(_) => write!(f, "the browser profile catalog refused the request"),
            Self::Metadata(error) => write!(f, "{error}"),
            Self::UnknownProfile => write!(f, "the selected browser profile is not known"),
            Self::NotOwner => write!(f, "the selected browser profile belongs to another owner"),
            Self::DefaultProfile => {
                write!(f, "the default Browser profile keeps its existing context")
            }
            Self::TabInUse => write!(f, "the Browser tab already has a profile"),
            Self::LeaseStale => write!(f, "the Browser tab's profile binding is stale"),
            Self::IsolatedTabMismatch => {
                write!(f, "the isolated browser profile belongs to another tab")
            }
            Self::ContextCreationFailed => {
                write!(f, "the browser profile's context couldn't be made")
            }
            Self::ContextNotReady => {
                write!(f, "the browser profile's context isn't initialized yet")
            }
            Self::Page(why) => write!(f, "{why}"),
        }
    }
}

impl std::error::Error for ProfileHostError {}

/// The one app-wide profile catalog and context seam for Browser pages.
pub struct ProfileHost {
    state: Rc<RefCell<HostState>>,
}

struct HostState {
    catalog: ProfileCatalog,
    contexts: BrowserContexts<CefProfileFactory>,
}

impl ProfileHost {
    /// Uses the same canonical root as CEF's `root_cache_path`. Call after the
    /// runtime is ready and that directory exists.
    pub fn new(root: &Path) -> Result<Self, ProfileHostError> {
        let root = ContextRoot::new(root).map_err(|error| match error {
            PathError::RootUnavailable => ProfileHostError::RootUnavailable,
            PathError::RootNotDirectory => ProfileHostError::RootNotDirectory,
            PathError::PathEscapesRoot | PathError::PathUnavailable => {
                ProfileHostError::RootUnavailable
            }
        })?;
        let contexts = BrowserContexts::new(root.clone(), CefProfileFactory::new(&root));
        Ok(Self {
            state: Rc::new(RefCell::new(HostState {
                catalog: ProfileCatalog::new(),
                contexts,
            })),
        })
    }

    /// The catalog's profiles, including the existing launcher profile.
    pub fn profiles(&self) -> Vec<BrowserProfile> {
        self.state.borrow().catalog.profiles().cloned().collect()
    }

    pub fn profile(&self, profile: &ProfileId) -> Option<BrowserProfile> {
        self.state.borrow().catalog.profile(profile).cloned()
    }

    pub fn profile_owner(&self, profile: &ProfileId) -> Option<OwnerId> {
        self.state.borrow().catalog.profile_owner(profile).cloned()
    }

    /// Whether any live Browser tab still holds this profile's lease. A named
    /// profile deletion is refused while this is true; releasing the page
    /// releases its lease and the named context's reference.
    pub fn profile_in_use(&self, profile: &ProfileId) -> bool {
        !self.state.borrow().catalog.tabs_using(profile).is_empty()
    }

    /// Whether this lease is still current and is the profile's only live
    /// binding. A person's site-data reset uses this before and after its
    /// command; the launcher and shared profiles are refused.
    pub fn exclusive_binding(&self, lease: &ProfileLease) -> bool {
        self.state.borrow().catalog.exclusive_binding(lease)
    }

    /// The typed, person-only plan for one exact origin in one exclusive
    /// profile. It carries no path, cookie or value and is not an agent
    /// capability.
    pub fn site_data_plan(
        &self,
        lease: &ProfileLease,
        origin: &Origin,
        data: SiteDataType,
    ) -> Result<SiteDataClearPlan, DataRefusal> {
        let state = self.state.borrow();
        let target = DataTarget::new(lease.profile().clone(), origin.clone());
        let grant = Grant::person(lease.profile().clone(), origin.clone());
        let request = DataRequest::new(&target, Principal::Person, Capability::SiteDataClear)
            .with_lease(lease);
        SiteDataClearPlan::new(&state.catalog, &grant, &request, data)
    }

    pub fn add_persistent(
        &self,
        id: ProfileId,
        label: ProfileLabel,
        owner: OwnerId,
    ) -> Result<(), ProfileHostError> {
        self.state
            .borrow_mut()
            .catalog
            .add_persistent(id, label, owner)
            .map_err(ProfileHostError::Catalog)
    }

    /// Renames one named persistent profile owned by `requester`. This
    /// changes only catalog metadata; the id, storage name and any site data
    /// stay as they were.
    pub fn rename_named(
        &self,
        id: &ProfileId,
        requester: &OwnerId,
        label: ProfileLabel,
    ) -> Result<(), ProfileHostError> {
        self.state
            .borrow_mut()
            .catalog
            .rename_named(id, requester, label)
            .map_err(ProfileHostError::Catalog)
    }

    /// Removes one unreferenced named profile from the catalog. No directory,
    /// cookie or site data is touched; the caller writes the metadata file
    /// first and restores it if this is refused.
    pub fn remove_named(
        &self,
        id: &ProfileId,
        requester: &OwnerId,
    ) -> Result<(), ProfileHostError> {
        self.state
            .borrow_mut()
            .catalog
            .remove_named(id, requester)
            .map_err(ProfileHostError::Catalog)
    }

    pub fn add_isolated(
        &self,
        id: ProfileId,
        label: ProfileLabel,
        owner: OwnerId,
        tab: TabId,
    ) -> Result<(), ProfileHostError> {
        self.state
            .borrow_mut()
            .catalog
            .add_isolated(id, label, owner, tab)
            .map_err(ProfileHostError::Catalog)
    }

    /// Reconstructs the named profiles from the versioned owner-only file
    /// under this host's canonical root. The default and any isolated
    /// profiles stay as they are; no CEF context is opened. Call this once at
    /// startup, before Browser tabs are bound.
    pub fn load_named_profiles(&self) -> Result<usize, ProfileHostError> {
        let root = self
            .state
            .borrow()
            .contexts
            .root()
            .canonical()
            .to_path_buf();
        let mut state = self.state.borrow_mut();
        browser_profile_catalog_file::load_into(&root, &mut state.catalog)
            .map_err(ProfileHostError::Metadata)
    }

    /// Writes the catalog's named persistent profiles to that same file. The
    /// launcher and isolated profiles are not written. Call after a person
    /// changes the named-profile list.
    pub fn save_named_profiles(&self) -> Result<(), ProfileHostError> {
        let root = self
            .state
            .borrow()
            .contexts
            .root()
            .canonical()
            .to_path_buf();
        let state = self.state.borrow();
        browser_profile_catalog_file::save_from(&root, &state.catalog)
            .map_err(ProfileHostError::Metadata)
    }

    /// Opens a Browser page in `parent` with the selected named or isolated
    /// context. The returned page owns the context lease and releases it when
    /// the page is dropped. This never uses the default Browser context.
    ///
    /// A named context that CEF has not initialized yet is refused with
    /// [`ProfileHostError::ContextNotReady`]: callers that can wait use
    /// [`ProfileHost::prepare_page`] and [`PreparedPage::open`] instead. That
    /// keeps this synchronous entry point from making a browser on an
    /// uninitialized context.
    pub fn open_page(
        &self,
        parent: *mut std::ffi::c_void,
        url: &str,
        selection: ProfileSelection,
    ) -> Result<(PanelPage, mpsc::UnboundedReceiver<Event>), ProfileHostError> {
        self.open_page_with_file_host(parent, url, selection, None)
    }

    /// The same prepared-page open, forwarding the parent's per-tab Browser
    /// file host. Profile selection, readiness and CEF context verification
    /// are unchanged; this creates or switches no profile.
    pub fn open_page_with_file_host(
        &self,
        parent: *mut std::ffi::c_void,
        url: &str,
        selection: ProfileSelection,
        file_host: Option<Arc<dyn FileAttachmentHost>>,
    ) -> Result<(PanelPage, mpsc::UnboundedReceiver<Event>), ProfileHostError> {
        if parent.is_null() {
            return Err(ProfileHostError::Page(
                "the window has no view to put the page in".into(),
            ));
        }
        let prepared = self.prepare_page_with_file_host(selection, file_host)?;
        match prepared.ready_now() {
            Some(Ok(())) => prepared.open(parent, url),
            Some(Err(error)) => Err(error),
            None => Err(ProfileHostError::ContextNotReady),
        }
    }

    /// Reserves exactly one profile lease and context for a Browser page
    /// without creating the page yet. A named context may still be starting:
    /// [`PreparedPage::ready`] resolves when CEF reports it initialized, and
    /// [`PreparedPage::open`] rechecks the lease before making the browser.
    /// Dropping the prepared page releases exactly this lease and context.
    pub fn prepare_page(
        &self,
        selection: ProfileSelection,
    ) -> Result<PreparedPage, ProfileHostError> {
        self.prepare_page_with_file_host(selection, None)
    }

    /// The prepared-page path with the per-tab file host carried through the
    /// readiness wait to the one exact `PreparedPage::open`.
    pub fn prepare_page_with_file_host(
        &self,
        selection: ProfileSelection,
        file_host: Option<Arc<dyn FileAttachmentHost>>,
    ) -> Result<PreparedPage, ProfileHostError> {
        // Creating a RequestContext before cef::initialize would be outside
        // the supported runtime path; fail before touching the context seam.
        if super::super::host::status() != super::super::host::Status::Ready {
            return Err(ProfileHostError::RuntimeNotReady);
        }
        let (context, ready) = self.bind(&selection).inspect_err(|_| {
            self.state.borrow_mut().catalog.retire_isolated(
                &selection.profile,
                &selection.owner,
                &selection.tab,
            );
        })?;
        Ok(PreparedPage {
            context,
            ready,
            file_host,
        })
    }

    /// Drops every named and temporary context. Call after the Browser pages
    /// have been dropped and before CEF shutdown. The launcher and sealed
    /// contexts are not held here and are untouched.
    pub fn release_all(&self) -> usize {
        self.state.borrow_mut().contexts.release_all()
    }

    fn bind(
        &self,
        selection: &ProfileSelection,
    ) -> Result<(ProfileContext, ContextReady), ProfileHostError> {
        let mut state = self.state.borrow_mut();
        let is_default = {
            let profile = state
                .catalog
                .profile(&selection.profile)
                .ok_or(ProfileHostError::UnknownProfile)?;
            matches!(profile.storage(), Some(PersistentStorage::Launcher))
        };
        if is_default {
            return Err(ProfileHostError::DefaultProfile);
        }
        let owner = state
            .catalog
            .profile_owner(&selection.profile)
            .ok_or(ProfileHostError::UnknownProfile)?;
        if !owner.is_app() && owner != &selection.owner {
            return Err(ProfileHostError::NotOwner);
        }
        // One Browser page per tab. The parent closes the old page first; its
        // ProfileContext drop releases the old lease and temporary context.
        if state.catalog.lease_for(&selection.tab).is_some() {
            return Err(ProfileHostError::TabInUse);
        }
        let lease = state
            .catalog
            .assign_tab(
                selection.tab.clone(),
                selection.owner.clone(),
                &selection.profile,
            )
            .map_err(ProfileHostError::from_catalog)?;
        if !state.catalog.lease_is_current(&lease) {
            let _ = state.catalog.release_tab(&selection.tab);
            return Err(ProfileHostError::LeaseStale);
        }
        let created = {
            let HostState { catalog, contexts } = &mut *state;
            contexts.for_lease(catalog, &lease)
        };
        let (handle, ready) = match created {
            Ok(created) => created,
            Err(error) => {
                let _ = state.catalog.release_tab(&selection.tab);
                return Err(ProfileHostError::from_context(error));
            }
        };
        Ok((
            ProfileContext {
                host: Rc::clone(&self.state),
                lease,
                handle,
            },
            ready,
        ))
    }
}

/// One reservation of a Browser profile lease and its context, before a page
/// exists. The caller may await [`PreparedPage::ready`] without blocking the
/// UI thread, then call [`PreparedPage::open`]. Dropping the prepared page
/// releases exactly its lease and context.
pub struct PreparedPage {
    context: ProfileContext,
    ready: ContextReady,
    file_host: Option<Arc<dyn FileAttachmentHost>>,
}

impl PreparedPage {
    /// Resolves when CEF reports the named context initialized, or with a
    /// staged error. Every caller sharing this named context sees the same
    /// outcome. The returned future owns its signal and is `'static`, so a
    /// frame-driven caller can await it without borrowing this page.
    pub fn ready(
        &self,
    ) -> impl std::future::Future<Output = Result<(), ProfileHostError>> + 'static {
        let ready = self.ready.clone();
        async move {
            ready
                .wait()
                .await
                .map_err(|_| ProfileHostError::ContextCreationFailed)
        }
    }

    /// Polls once without waiting. `None` means the context is still starting.
    pub fn ready_now(&self) -> Option<Result<(), ProfileHostError>> {
        self.ready
            .now()
            .map(|result| result.map_err(|_| ProfileHostError::ContextCreationFailed))
    }

    /// Whether this reservation's lease is still the tab's current binding.
    pub fn lease_current(&self) -> bool {
        self.context.lease_is_current()
    }

    /// Makes the Browser page now. It starts at `first_url`; a caller that
    /// must not navigate after a refusal can use `about:blank` and load the
    /// real address only after this returns. The runtime, parent and lease are
    /// checked again here, after any wait.
    pub fn open(
        self,
        parent: *mut std::ffi::c_void,
        first_url: &str,
    ) -> Result<(PanelPage, mpsc::UnboundedReceiver<Event>), ProfileHostError> {
        if super::super::host::status() != super::super::host::Status::Ready {
            return Err(ProfileHostError::RuntimeNotReady);
        }
        if parent.is_null() {
            return Err(ProfileHostError::Page(
                "the window has no view to put the page in".into(),
            ));
        }
        if !self.context.lease_is_current() {
            return Err(ProfileHostError::LeaseStale);
        }
        match self.ready_now() {
            Some(Ok(())) => {}
            Some(Err(error)) => return Err(error),
            None => return Err(ProfileHostError::ContextNotReady),
        }
        let PreparedPage {
            context, file_host, ..
        } = self;
        PanelPage::open_with_profile_and_file_host(
            parent,
            first_url,
            Kind::Browser,
            Some(context),
            file_host,
        )
        .map_err(ProfileHostError::Page)
    }
}

impl ProfileHostError {
    fn from_catalog(error: ProfileError) -> Self {
        match error {
            ProfileError::UnknownProfile => Self::UnknownProfile,
            ProfileError::NotOwner => Self::NotOwner,
            ProfileError::TabAlreadyAssigned => Self::TabInUse,
            ProfileError::IsolatedProfileTabMismatch => Self::IsolatedTabMismatch,
            other => Self::Catalog(other),
        }
    }

    fn from_context(error: ContextError) -> Self {
        match error {
            ContextError::UnknownProfile => Self::UnknownProfile,
            ContextError::StaleLease => Self::LeaseStale,
            ContextError::NotIsolatedTab => Self::IsolatedTabMismatch,
            ContextError::OwnerMismatch => Self::NotOwner,
            ContextError::LauncherIsDefaultOnly => Self::DefaultProfile,
            ContextError::NotPersistent
            | ContextError::NotIsolated
            | ContextError::ContextIdentityChanged
            | ContextError::Path(_)
            | ContextError::CreateFailed => Self::ContextCreationFailed,
        }
    }
}

/// A page's hold on one lease and one CEF context. Dropping it releases the
/// catalog lease and the seam's named/temporary handle.
pub(crate) struct ProfileContext {
    host: Rc<RefCell<HostState>>,
    lease: ProfileLease,
    handle: RequestContext,
}

impl ProfileContext {
    pub(crate) fn context(&self) -> RequestContext {
        self.handle.clone()
    }

    pub(crate) fn lease(&self) -> &ProfileLease {
        &self.lease
    }

    fn lease_is_current(&self) -> bool {
        self.host
            .try_borrow()
            .is_ok_and(|state| state.catalog.lease_is_current(&self.lease))
    }
}

impl Drop for ProfileContext {
    fn drop(&mut self) {
        let Ok(mut state) = self.host.try_borrow_mut() else {
            return;
        };
        let tab = self.lease.tab().clone();
        if state.catalog.lease_is_current(&self.lease) {
            let _ = state.catalog.release_tab(&tab);
            state
                .catalog
                .retire_isolated(self.lease.profile(), self.lease.owner(), &tab);
            let HostState { catalog, contexts } = &mut *state;
            let _ = contexts.release_tab(catalog, &tab);
        } else if state.catalog.lease_for(&tab).is_none() {
            // The catalog lease was already released independently; clean up
            // the temporary slot, but never the slot of a newer lease.
            let HostState { catalog, contexts } = &mut *state;
            let _ = contexts.release_tab(catalog, &tab);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};

    struct TempRoot(PathBuf);

    impl TempRoot {
        fn new(name: &str) -> Self {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let path = std::env::temp_dir().join(format!(
                "tb-profile-host-{name}-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            let _ = std::fs::remove_dir_all(&path);
            std::fs::create_dir_all(&path).unwrap();
            Self(std::fs::canonicalize(&path).unwrap())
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

    #[test]
    fn profile_in_use_follows_the_catalog_lease_and_gates_rename_removal() {
        let root = TempRoot::new("leases");
        let host = ProfileHost::new(root.path()).unwrap();
        let owner = OwnerId::parse("thread-a").unwrap();
        let profile = ProfileId::parse("work").unwrap();
        let label = ProfileLabel::parse("Work").unwrap();
        host.add_persistent(profile.clone(), label, owner.clone())
            .unwrap();
        assert!(!host.profile_in_use(&profile));
        host.rename_named(&profile, &owner, ProfileLabel::parse("Work notes").unwrap())
            .unwrap();
        assert_eq!(
            host.profile(&profile).unwrap().label().as_str(),
            "Work notes"
        );

        let lease = host
            .state
            .borrow_mut()
            .catalog
            .assign_tab(TabId::parse("tab-1").unwrap(), owner.clone(), &profile)
            .unwrap();
        assert!(host.profile_in_use(&profile));
        assert!(matches!(
            host.remove_named(&profile, &owner),
            Err(ProfileHostError::Catalog(ProfileError::ProfileInUse))
        ));
        host.state.borrow_mut().catalog.release_tab(lease.tab());
        assert!(!host.profile_in_use(&profile));
        host.remove_named(&profile, &owner).unwrap();
        assert!(host.profile(&profile).is_none());
    }
}

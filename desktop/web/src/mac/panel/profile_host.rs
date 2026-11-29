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

use std::cell::RefCell;
use std::fmt;
use std::path::Path;
use std::rc::Rc;

use cef::RequestContext;
use futures::channel::mpsc;
use threadbear_core::browser_data::{
    BrowserProfile, OwnerId, PersistentStorage, ProfileCatalog, ProfileError, ProfileId,
    ProfileLabel, ProfileLease, TabId,
};

use super::browser_contexts::{BrowserContexts, ContextError, ContextRoot, PathError};
use super::cef_profile_factory::CefProfileFactory;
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
    UnknownProfile,
    NotOwner,
    DefaultProfile,
    TabInUse,
    LeaseStale,
    IsolatedTabMismatch,
    ContextCreationFailed,
    Page(String),
}

impl fmt::Display for ProfileHostError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::RootUnavailable => write!(f, "the browser profile root is not available"),
            Self::RootNotDirectory => write!(f, "the browser profile root is not a directory"),
            Self::RuntimeNotReady => write!(f, "the web runtime isn't running"),
            Self::Catalog(_) => write!(f, "the browser profile catalog refused the request"),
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

    /// Opens a Browser page in `parent` with the selected named or isolated
    /// context. The returned page owns the context lease and releases it when
    /// the page is dropped. This never uses the default Browser context.
    pub fn open_page(
        &self,
        parent: *mut std::ffi::c_void,
        url: &str,
        selection: ProfileSelection,
    ) -> Result<(PanelPage, mpsc::UnboundedReceiver<Event>), ProfileHostError> {
        // Creating a RequestContext before cef::initialize would be outside
        // the supported runtime path; fail before touching the context seam.
        if super::super::host::status() != super::super::host::Status::Ready {
            return Err(ProfileHostError::RuntimeNotReady);
        }
        if parent.is_null() {
            return Err(ProfileHostError::Page(
                "the window has no view to put the page in".into(),
            ));
        }
        let context = self.bind(&selection).inspect_err(|_| {
            self.state.borrow_mut().catalog.retire_isolated(
                &selection.profile,
                &selection.owner,
                &selection.tab,
            );
        })?;
        PanelPage::open_with_profile(parent, url, Kind::Browser, Some(context))
            .map_err(ProfileHostError::Page)
    }

    /// Drops every named and temporary context. Call after the Browser pages
    /// have been dropped and before CEF shutdown. The launcher and sealed
    /// contexts are not held here and are untouched.
    pub fn release_all(&self) -> usize {
        self.state.borrow_mut().contexts.release_all()
    }

    fn bind(&self, selection: &ProfileSelection) -> Result<ProfileContext, ProfileHostError> {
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
        let handle = match created {
            Ok(handle) => handle,
            Err(error) => {
                let _ = state.catalog.release_tab(&selection.tab);
                return Err(ProfileHostError::from_context(error));
            }
        };
        Ok(ProfileContext {
            host: Rc::clone(&self.state),
            lease,
            handle,
        })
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

//! Named and temporary CEF browser contexts, as one seam for `panel.rs`.
//!
//! `ProfileCatalog` stays the only browser/profile registry. This module only
//! owns the CEF `RequestContext` handles a browser page needs, keyed by the
//! catalog's lease. It keeps no tab list: `release_tab` asks the catalog which
//! profiles still have a tab, so there is not a second browser registry here.
//!
//! - The existing agent-created ordinary `Kind::Browser` context is passed in
//!   as [`BrowserContexts::default_shared`] and is never created or replaced
//!   here. That keeps its process-local, in-memory context and behaviour.
//! - The built-in default profile has its own persistent context here for a
//!   person-created ordinary macOS Browser tab. Its cache path is the derived
//!   `default` storage component directly under the canonical root, never the
//!   root itself or the global `panels` path.
//! - A named context is for one persistent custom profile. It shares only by
//!   the catalog's app-owned profile identity, or by the same private
//!   profile/owner pair. The cache path is one safe component under the
//!   canonical launcher profile root, never the global `panels` path and never
//!   the CEF global context.
//! - A temporary context is for one isolated profile/tab and is never shared
//!   with another tab. A new lease for the same tab replaces the handle in the
//!   map; the parent must close the old page so CEF can release it.
//!
//! `Patch`, `Convex` and sealed contexts stay in their existing code paths and
//! must not be routed here. This module does not create, promote or delete a
//! directory, and it does not persist profile metadata: the parent's existing
//! `ProfileCatalog`/`PersistentStorage` is the authority. A named context is
//! authorized by a current [`ProfileLease`]; releasing that tab removes the
//! lease's hold and drops the last handle when no other tab uses the key.
//!
//! The parent implements [`ContextFactory`] with the pinned CEF build. The
//! exact setup calls are:
//!
//! ```ignore
//! // Persistent/named, with the handler that reports initialization:
//! let mut settings = cef::RequestContextSettings::default();
//! let cache_path = cache_path.to_string_lossy();
//! settings.cache_path = cef::CefString::from(cache_path.as_ref());
//! settings.persist_session_cookies = 1;
//! let mut handler = NamedContextHandler::new(...);
//! cef::request_context_create_context(Some(&settings), Some(&mut handler))
//! // handler impl RequestContextHandler:
//! // fn on_request_context_initialized(&self, request_context) { ... }
//!
//! // Temporary/isolated: an empty cache_path and zero persist flag.
//! let settings = cef::RequestContextSettings::default();
//! cef::request_context_create_context(Some(&settings), None)
//! ```
//!
//! The callback is CEF's pinned
//! `include/cef_request_context_handler.h::OnRequestContextInitialized`; it
//! runs on the browser UI thread after the context is ready. Its one result is
//! kept in [`ContextReady`] and shared by every lease for that named context.
//! The pinned `libcef/browser/browser_host_create.cc` waits inside the
//! asynchronous `CreateBrowser`; this seam instead waits before the existing
//! synchronous page creation, so no browser is built on an uninitialized
//! context. No caller blocks the UI thread.
//!
//! `cef::RequestContext` is reference counted (`Clone` adds a reference and
//! `Drop` releases one). The map keeps one reference while at least one lease
//! holds the key; each page/browser keeps its own. On shutdown the parent must
//! close the pages, call [`BrowserContexts::release_all`] (or drop it), then
//! let `host.rs` shut CEF down. Never return
//! `request_context_get_global_context()` or a
//! `request_context_cef_create_context_shared()` handle as a fallback: either
//! would mix this profile's storage with another context.
//!
//! Until the real signed CEF test proves that `cache_path` creation is safe,
//! the parent must use a dedicated test root and must not create, promote or
//! delete a named directory under the launcher profile. This module only
//! canonicalizes the existing root and checks that a named path stays under it.
//!
//! The split follows T3 Code's `ServerBrowserContexts` (commit
//! `46c0db9b2753a4b3501c039be16ff0bac8d86000`, MIT; notice
//! `docs/third-party/t3-code-MIT.txt`): a persistent context is cached by
//! profile id, an isolated context is keyed by the tab's isolation key, and
//! the shared browser/context lifetime is reference counted. No T3 source is
//! copied; its tests are the regression reference for profile sharing and
//! isolated teardown.

use std::collections::BTreeMap;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use futures::channel::oneshot;
use futures::future::{BoxFuture, Shared};
use futures::FutureExt as _;
use threadbear_core::browser_data::{
    OwnerId, PersistentStorage, ProfileCatalog, ProfileId, ProfileInstance, ProfileKind,
    ProfileLease, StorageId, TabId,
};

/// Why a named or temporary context could not be used.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ContextError {
    UnknownProfile,
    StaleLease,
    NotPersistent,
    NotIsolated,
    NotIsolatedTab,
    OwnerMismatch,
    ContextIdentityChanged,
    Path(PathError),
    CreateFailed,
}

impl From<PathError> for ContextError {
    fn from(error: PathError) -> Self {
        Self::Path(error)
    }
}

/// Why a cache path could not be accepted. The details stay in the parent's
/// log; none of these variants carries a path string.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum PathError {
    RootUnavailable,
    RootNotDirectory,
    PathEscapesRoot,
    PathUnavailable,
}

type ContextReadiness = Shared<BoxFuture<'static, Result<(), ContextError>>>;

/// CEF initializes a non-global request context asynchronously. One named
/// context's readiness is shared by every lease and page that use it: the
/// parent's `CefRequestContextHandler::OnRequestContextInitialized` sends the
/// result once, and any number of waiters observe the same outcome. `wait`
/// returns only `Ok(())` or `Err(())`, so the CEF handle and its error details
/// stay inside this module. Creating one never blocks the UI thread.
#[derive(Clone)]
pub(crate) struct ContextReady(ContextReadiness);

impl ContextReady {
    /// A context that needs no asynchronous initialization, such as the
    /// existing in-memory temporary context.
    pub(crate) fn ready() -> Self {
        Self(
            futures::future::ready(Ok::<(), ContextError>(()))
                .boxed()
                .shared(),
        )
    }

    /// One context's readiness, completed by the parent's initialized
    /// callback. Dropping the sender without a result is a context failure,
    /// never readiness.
    pub(crate) fn from_callback(receiver: oneshot::Receiver<Result<(), ContextError>>) -> Self {
        Self(
            async move { receiver.await.unwrap_or(Err(ContextError::CreateFailed)) }
                .boxed()
                .shared(),
        )
    }

    /// Polls without waiting. The parent uses this to keep a ready context on
    /// its existing synchronous page path.
    pub(crate) fn now(&self) -> Option<Result<(), ContextError>> {
        self.0.clone().now_or_never()
    }

    /// Waits for the callback. The error stays opaque: the caller reports the
    /// context-startup stage, not a path or another context's details.
    pub(crate) async fn wait(&self) -> Result<(), ()> {
        match self.0.clone().await {
            Ok(()) => Ok(()),
            Err(_) => Err(()),
        }
    }
}

/// The canonical launcher profile root. It is the app-owned
/// `web_runtime::Layout::profile()` path, not the global `panels` cache path.
/// Building one does not create anything.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ContextRoot {
    canonical: PathBuf,
}

impl ContextRoot {
    pub(crate) fn new(root: &Path) -> Result<Self, PathError> {
        let canonical = std::fs::canonicalize(root).map_err(|_| PathError::RootUnavailable)?;
        if !canonical.is_dir() {
            return Err(PathError::RootNotDirectory);
        }
        Ok(Self { canonical })
    }

    pub(crate) fn canonical(&self) -> &Path {
        &self.canonical
    }

    /// Resolves one app-owned storage component under the canonical root.
    /// Existing entries are canonicalized as well, so a symlink that leads
    /// outside the root is refused. A missing entry is allowed: CEF creates
    /// it only for a checked persistent context.
    pub(crate) fn named_path(&self, storage: &StorageId) -> Result<PathBuf, PathError> {
        let root_now =
            std::fs::canonicalize(&self.canonical).map_err(|_| PathError::RootUnavailable)?;
        if root_now != self.canonical {
            return Err(PathError::PathEscapesRoot);
        }
        let candidate = storage.resolve_under(&self.canonical);
        if candidate.parent() != Some(self.canonical.as_path()) {
            return Err(PathError::PathEscapesRoot);
        }
        match std::fs::symlink_metadata(&candidate) {
            Ok(metadata) => {
                if metadata.file_type().is_symlink() {
                    let resolved = std::fs::canonicalize(&candidate)
                        .map_err(|_| PathError::PathUnavailable)?;
                    return if resolved.starts_with(&self.canonical) {
                        // A link inside the root is still not this profile's own
                        // directory, and following it could mix two profiles.
                        Err(PathError::PathUnavailable)
                    } else {
                        Err(PathError::PathEscapesRoot)
                    };
                }
                if !metadata.is_dir() {
                    return Err(PathError::PathUnavailable);
                }
                let resolved =
                    std::fs::canonicalize(&candidate).map_err(|_| PathError::PathUnavailable)?;
                if !resolved.starts_with(&self.canonical) {
                    return Err(PathError::PathEscapesRoot);
                }
                if resolved != candidate || !resolved.is_dir() {
                    return Err(PathError::PathUnavailable);
                }
            }
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(_) => return Err(PathError::PathUnavailable),
        }
        Ok(candidate)
    }
}

/// The parent's CEF adapter. The associated handle is `cef::RequestContext`
/// in the real app and a fake in tests, so the policy needs no CEF init.
pub(crate) trait ContextFactory {
    type Handle: Clone;

    /// A persistent context with exactly this cache path, and the signal that
    /// CEF has initialized it. The parent maps it to
    /// `RequestContextSettings { cache_path, persist_session_cookies: 1 }`
    /// plus a `RequestContextHandler::OnRequestContextInitialized` that
    /// verifies the same path again and resolves the signal.
    fn create_named(&mut self, cache_path: &Path) -> Option<(Self::Handle, ContextReady)>;

    /// An in-memory context with the default settings (empty `cache_path`,
    /// no persisted session cookies).
    fn create_temporary(&mut self) -> Option<Self::Handle>;
}

/// Who may share a named context. The catalog's `app` owner is shared across
/// tabs; a private profile is only shared by the same owner.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum NamedContextKey {
    App(ProfileId),
    Private { profile: ProfileId, owner: OwnerId },
}

impl NamedContextKey {
    fn profile(&self) -> &ProfileId {
        match self {
            Self::App(profile) => profile,
            Self::Private { profile, .. } => profile,
        }
    }

    fn for_lease(catalog: &ProfileCatalog, lease: &ProfileLease) -> Result<Self, ContextError> {
        let owner = catalog
            .profile_owner(lease.profile())
            .ok_or(ContextError::UnknownProfile)?;
        if owner.is_app() {
            return Ok(Self::App(lease.profile().clone()));
        }
        if owner != lease.owner() {
            return Err(ContextError::OwnerMismatch);
        }
        Ok(Self::Private {
            profile: lease.profile().clone(),
            owner: owner.clone(),
        })
    }
}

struct NamedSlot<H> {
    path: PathBuf,
    handle: H,
    ready: ContextReady,
}

struct TemporarySlot<H> {
    instance: ProfileInstance,
    handle: H,
}

/// The context handles for named and temporary browser profiles. There is no
/// static instance: the parent owns one for the app, and the existing default
/// context stays outside it.
pub(crate) struct BrowserContexts<F: ContextFactory> {
    root: ContextRoot,
    factory: F,
    named: BTreeMap<NamedContextKey, NamedSlot<F::Handle>>,
    temporary: BTreeMap<TabId, TemporarySlot<F::Handle>>,
}

impl<F: ContextFactory> BrowserContexts<F> {
    pub(crate) fn new(root: ContextRoot, factory: F) -> Self {
        Self {
            root,
            factory,
            named: BTreeMap::new(),
            temporary: BTreeMap::new(),
        }
    }

    #[cfg(test)]
    pub(crate) fn default_shared(&self, existing: &F::Handle) -> F::Handle {
        existing.clone()
    }

    /// The context a current lease selects: a persistent named/default profile
    /// or a temporary context for its own isolated tab. A persistent context
    /// comes with its shared readiness; a temporary one is already usable, so
    /// its readiness is immediate.
    pub(crate) fn for_lease(
        &mut self,
        catalog: &ProfileCatalog,
        lease: &ProfileLease,
    ) -> Result<(F::Handle, ContextReady), ContextError> {
        if !catalog.lease_is_current(lease) {
            return Err(ContextError::StaleLease);
        }
        let profile = catalog
            .profile(lease.profile())
            .ok_or(ContextError::UnknownProfile)?;
        match profile.storage() {
            Some(PersistentStorage::AppOwned(_)) | Some(PersistentStorage::Launcher) => {
                self.named_ready(catalog, lease)
            }
            None => self
                .temporary(catalog, lease)
                .map(|handle| (handle, ContextReady::ready())),
        }
    }

    /// A persistent custom profile's context. The lease must still be the
    /// tab's current binding; the profile must be persistent with app-owned
    /// storage, and the owner must permit sharing.
    #[cfg(test)]
    pub(crate) fn named(
        &mut self,
        catalog: &ProfileCatalog,
        lease: &ProfileLease,
    ) -> Result<F::Handle, ContextError> {
        self.named_ready(catalog, lease).map(|(handle, _)| handle)
    }

    /// The named context and the shared signal that CEF has initialized it.
    /// Every lease that selects the same named context gets the same signal,
    /// including one that arrives while the first is still starting.
    pub(crate) fn named_ready(
        &mut self,
        catalog: &ProfileCatalog,
        lease: &ProfileLease,
    ) -> Result<(F::Handle, ContextReady), ContextError> {
        if !catalog.lease_is_current(lease) {
            return Err(ContextError::StaleLease);
        }
        let profile = catalog
            .profile(lease.profile())
            .ok_or(ContextError::UnknownProfile)?;
        if profile.kind() != ProfileKind::Persistent {
            return Err(ContextError::NotPersistent);
        }
        let storage = match profile.storage() {
            Some(PersistentStorage::AppOwned(storage)) => storage.clone(),
            // The human default is persistent in exactly one validated child
            // of the canonical root. It is not the root or global panels path.
            Some(PersistentStorage::Launcher) => StorageId::for_profile(profile.id()),
            None => return Err(ContextError::NotPersistent),
        };
        let key = NamedContextKey::for_lease(catalog, lease)?;
        let path = self.root.named_path(&storage)?;

        if let Some(slot) = self.named.get_mut(&key) {
            if slot.path != path {
                return Err(ContextError::ContextIdentityChanged);
            }
            return Ok((slot.handle.clone(), slot.ready.clone()));
        }

        let (handle, ready) = self
            .factory
            .create_named(&path)
            .ok_or(ContextError::CreateFailed)?;
        self.named.insert(
            key,
            NamedSlot {
                path,
                handle: handle.clone(),
                ready: ready.clone(),
            },
        );
        Ok((handle, ready))
    }

    /// An isolated profile's context, for exactly its own tab. A second tab
    /// never receives this handle. A new lease for the same tab replaces the
    /// map's handle; the parent closes the old page before that switch.
    pub(crate) fn temporary(
        &mut self,
        catalog: &ProfileCatalog,
        lease: &ProfileLease,
    ) -> Result<F::Handle, ContextError> {
        if !catalog.lease_is_current(lease) {
            return Err(ContextError::StaleLease);
        }
        let profile = catalog
            .profile(lease.profile())
            .ok_or(ContextError::UnknownProfile)?;
        if profile.kind() != ProfileKind::Isolated {
            return Err(ContextError::NotIsolated);
        }
        if profile.isolated_tab() != Some(lease.tab()) {
            return Err(ContextError::NotIsolatedTab);
        }
        let owner = catalog
            .profile_owner(profile.id())
            .ok_or(ContextError::UnknownProfile)?;
        if !owner.is_app() && owner != lease.owner() {
            return Err(ContextError::OwnerMismatch);
        }
        if let Some(slot) = self.temporary.get(lease.tab()) {
            if slot.instance == lease.instance() {
                return Ok(slot.handle.clone());
            }
        }

        let handle = self
            .factory
            .create_temporary()
            .ok_or(ContextError::CreateFailed)?;
        self.temporary.insert(
            lease.tab().clone(),
            TemporarySlot {
                instance: lease.instance(),
                handle: handle.clone(),
            },
        );
        Ok(handle)
    }

    /// Drops a tab's temporary handle and every named context the catalog no
    /// longer has any tab using. The caller releases the catalog lease first;
    /// this method never changes the catalog. A named context still used by
    /// another tab stays. Returns the number of handles removed from the map.
    pub(crate) fn release_tab(&mut self, catalog: &ProfileCatalog, tab: &TabId) -> usize {
        let mut released = usize::from(self.temporary.remove(tab).is_some());
        let unused: Vec<NamedContextKey> = self
            .named
            .keys()
            .filter(|key| catalog.tabs_using(key.profile()).is_empty())
            .cloned()
            .collect();
        for key in unused {
            self.named.remove(&key);
            released += 1;
        }
        released
    }

    /// Drops every persistent and temporary handle held here. The separate
    /// agent ordinary in-memory context is not stored here and is unaffected.
    /// Call after closing pages and before CEF shutdown.
    pub(crate) fn release_all(&mut self) -> usize {
        let released = self.named.len() + self.temporary.len();
        self.named.clear();
        self.temporary.clear();
        released
    }

    #[cfg(test)]
    pub(crate) fn named_len(&self) -> usize {
        self.named.len()
    }

    #[cfg(test)]
    pub(crate) fn temporary_len(&self) -> usize {
        self.temporary.len()
    }

    #[cfg(test)]
    pub(crate) fn is_empty(&self) -> bool {
        self.named.is_empty() && self.temporary.is_empty()
    }

    pub(crate) fn root(&self) -> &ContextRoot {
        &self.root
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::channel::oneshot;
    use std::cell::Cell;
    use std::rc::Rc;
    use std::sync::atomic::{AtomicU64, Ordering};
    use threadbear_core::browser_data::ProfileLabel;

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
                "tb-browser-contexts-{name}-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            let _ = std::fs::remove_dir_all(&path);
            std::fs::create_dir_all(&path).unwrap();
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

    #[derive(Debug)]
    struct FakeHandle {
        id: u32,
        live: Rc<Cell<usize>>,
    }

    impl FakeHandle {
        fn new(id: u32, live: &Rc<Cell<usize>>) -> Self {
            live.set(live.get() + 1);
            Self {
                id,
                live: live.clone(),
            }
        }
    }

    impl Clone for FakeHandle {
        fn clone(&self) -> Self {
            self.live.set(self.live.get() + 1);
            Self {
                id: self.id,
                live: self.live.clone(),
            }
        }
    }

    impl Drop for FakeHandle {
        fn drop(&mut self) {
            self.live.set(self.live.get() - 1);
        }
    }

    struct FakeFactory {
        next: u32,
        named_created: usize,
        temporary_created: usize,
        fail_named: bool,
        fail_temporary: bool,
        live: Rc<Cell<usize>>,
        named_paths: Rc<std::cell::RefCell<Vec<PathBuf>>>,
    }

    impl FakeFactory {
        fn new() -> Self {
            Self {
                next: 1,
                named_created: 0,
                temporary_created: 0,
                fail_named: false,
                fail_temporary: false,
                live: Rc::new(Cell::new(0)),
                named_paths: Rc::new(std::cell::RefCell::new(Vec::new())),
            }
        }
    }

    impl ContextFactory for FakeFactory {
        type Handle = FakeHandle;

        fn create_named(&mut self, cache_path: &Path) -> Option<(Self::Handle, ContextReady)> {
            if self.fail_named {
                return None;
            }
            self.named_created += 1;
            self.named_paths.borrow_mut().push(cache_path.to_path_buf());
            let id = self.next;
            self.next += 1;
            Some((FakeHandle::new(id, &self.live), ContextReady::ready()))
        }

        fn create_temporary(&mut self) -> Option<Self::Handle> {
            if self.fail_temporary {
                return None;
            }
            self.temporary_created += 1;
            let id = self.next;
            self.next += 1;
            Some(FakeHandle::new(id, &self.live))
        }
    }

    struct PendingNamedFactory {
        next: u32,
        sender: Rc<std::cell::RefCell<Option<oneshot::Sender<Result<(), ContextError>>>>>,
        live: Rc<Cell<usize>>,
    }

    impl PendingNamedFactory {
        fn new() -> Self {
            Self {
                next: 1,
                sender: Rc::new(std::cell::RefCell::new(None)),
                live: Rc::new(Cell::new(0)),
            }
        }
    }

    impl ContextFactory for PendingNamedFactory {
        type Handle = FakeHandle;

        fn create_named(&mut self, _cache_path: &Path) -> Option<(Self::Handle, ContextReady)> {
            let (tx, rx) = oneshot::channel();
            *self.sender.borrow_mut() = Some(tx);
            let id = self.next;
            self.next += 1;
            Some((
                FakeHandle::new(id, &self.live),
                ContextReady::from_callback(rx),
            ))
        }

        fn create_temporary(&mut self) -> Option<Self::Handle> {
            None
        }
    }

    fn add_persistent(catalog: &mut ProfileCatalog, id: &str, owner_id: &str) -> ProfileId {
        let profile = profile(id);
        catalog
            .add_persistent(profile.clone(), label(id), owner(owner_id))
            .unwrap();
        profile
    }

    fn add_isolated(
        catalog: &mut ProfileCatalog,
        id: &str,
        owner_id: &str,
        tab_id: &str,
    ) -> ProfileId {
        let profile = profile(id);
        catalog
            .add_isolated(profile.clone(), label(id), owner(owner_id), tab(tab_id))
            .unwrap();
        profile
    }

    #[test]
    fn existing_default_is_neither_created_nor_stored() {
        let root = TempRoot::new("default");
        let factory = FakeFactory::new();
        let live = factory.live.clone();
        let contexts = BrowserContexts::new(ContextRoot::new(root.path()).unwrap(), factory);
        let existing = FakeHandle::new(99, &live);
        let shared = contexts.default_shared(&existing);
        assert_eq!(shared.id, existing.id);
        assert_eq!(live.get(), 2);
        assert!(contexts.is_empty());
        assert_eq!(contexts.named_len(), 0);
        assert_eq!(contexts.temporary_len(), 0);
        drop(shared);
        drop(existing);
        assert_eq!(live.get(), 0);
    }

    #[test]
    fn a_named_context_shares_one_readiness_until_its_callback_fires() {
        let (tx, rx) = oneshot::channel();
        let ready = ContextReady::from_callback(rx);
        let same = ready.clone();
        assert_eq!(ready.now(), None);
        assert_eq!(same.now(), None);

        tx.send(Ok(())).unwrap();
        assert_eq!(ready.now(), Some(Ok(())));
        assert_eq!(same.now(), Some(Ok(())));

        let (tx, rx) = oneshot::channel();
        let failed = ContextReady::from_callback(rx);
        drop(tx);
        assert_eq!(failed.now(), Some(Err(ContextError::CreateFailed)));
    }

    #[test]
    fn a_named_context_started_by_one_tab_serves_the_next_while_it_initializes() {
        let root = TempRoot::new("pending-shared");
        let mut catalog = ProfileCatalog::new();
        let shared = add_persistent(&mut catalog, "shared", "app");
        let first = catalog
            .assign_tab(tab("tab-a"), owner("thread-a"), &shared)
            .unwrap();
        let second = catalog
            .assign_tab(tab("tab-b"), owner("thread-b"), &shared)
            .unwrap();
        let factory = PendingNamedFactory::new();
        let sender = factory.sender.clone();
        let mut contexts = BrowserContexts::new(ContextRoot::new(root.path()).unwrap(), factory);

        let (a, a_ready) = contexts.named_ready(&catalog, &first).unwrap();
        let (b, b_ready) = contexts.named_ready(&catalog, &second).unwrap();
        assert_eq!(a.id, b.id);
        assert_eq!(contexts.named_len(), 1);
        assert_eq!(a_ready.now(), None);
        assert_eq!(b_ready.now(), None);
        sender
            .borrow_mut()
            .take()
            .expect("one named context creation")
            .send(Ok(()))
            .unwrap();
        assert_eq!(a_ready.now(), Some(Ok(())));
        assert_eq!(b_ready.now(), Some(Ok(())));
    }

    #[test]
    fn an_app_owned_profile_shares_one_named_context() {
        let root = TempRoot::new("app-owned");
        let mut catalog = ProfileCatalog::new();
        let shared = add_persistent(&mut catalog, "shared", "app");
        let first = catalog
            .assign_tab(tab("tab-a"), owner("thread-a"), &shared)
            .unwrap();
        let second = catalog
            .assign_tab(tab("tab-b"), owner("thread-b"), &shared)
            .unwrap();
        let factory = FakeFactory::new();
        let live = factory.live.clone();
        let mut contexts = BrowserContexts::new(ContextRoot::new(root.path()).unwrap(), factory);

        let a = contexts.named(&catalog, &first).unwrap();
        let b = contexts.named(&catalog, &second).unwrap();
        assert_eq!(a.id, b.id);
        assert_eq!(live.get(), 3);
        assert_eq!(contexts.named_len(), 1);
        drop(a);
        drop(b);
        assert_eq!(live.get(), 1);
        assert!(catalog.release_tab(&tab("tab-a")));
        assert_eq!(contexts.release_tab(&catalog, &tab("tab-a")), 0);
        assert_eq!(live.get(), 1);
        assert!(catalog.release_tab(&tab("tab-b")));
        assert_eq!(contexts.release_tab(&catalog, &tab("tab-b")), 1);
        assert_eq!(live.get(), 0);
        assert!(contexts.is_empty());
    }

    #[test]
    fn a_private_profile_shares_only_with_its_owner_and_profile() {
        let root = TempRoot::new("private");
        let mut catalog = ProfileCatalog::new();
        let work = add_persistent(&mut catalog, "work", "thread-a");
        let other = add_persistent(&mut catalog, "other", "thread-a");
        let first = catalog
            .assign_tab(tab("tab-a"), owner("thread-a"), &work)
            .unwrap();
        let second = catalog
            .assign_tab(tab("tab-b"), owner("thread-a"), &work)
            .unwrap();
        let third = catalog
            .assign_tab(tab("tab-c"), owner("thread-a"), &other)
            .unwrap();
        let factory = FakeFactory::new();
        let mut contexts = BrowserContexts::new(ContextRoot::new(root.path()).unwrap(), factory);

        let a = contexts.named(&catalog, &first).unwrap();
        let b = contexts.named(&catalog, &second).unwrap();
        let c = contexts.named(&catalog, &third).unwrap();
        assert_eq!(a.id, b.id);
        assert_ne!(a.id, c.id);
        assert_eq!(contexts.named_len(), 2);
    }

    #[test]
    fn a_temporary_context_belongs_to_one_tab_and_lease() {
        let root = TempRoot::new("temporary");
        let mut catalog = ProfileCatalog::new();
        let first_profile = add_isolated(&mut catalog, "isolated-a", "thread-a", "tab-a");
        let second_profile = add_isolated(&mut catalog, "isolated-b", "thread-a", "tab-b");
        let first = catalog
            .assign_tab(tab("tab-a"), owner("thread-a"), &first_profile)
            .unwrap();
        let second = catalog
            .assign_tab(tab("tab-b"), owner("thread-a"), &second_profile)
            .unwrap();
        let factory = FakeFactory::new();
        let live = factory.live.clone();
        let mut contexts = BrowserContexts::new(ContextRoot::new(root.path()).unwrap(), factory);

        let a = contexts.temporary(&catalog, &first).unwrap();
        let a_again = contexts.temporary(&catalog, &first).unwrap();
        let b = contexts.temporary(&catalog, &second).unwrap();
        let first_id = a.id;
        assert_eq!(a.id, a_again.id);
        assert_ne!(a.id, b.id);
        assert_eq!(contexts.temporary_len(), 2);
        drop(a);
        drop(a_again);
        drop(b);

        let switched = catalog.switch_tab(&tab("tab-a"), &first_profile).unwrap();
        let next = contexts.temporary(&catalog, &switched).unwrap();
        assert_ne!(next.id, first_id);
        assert_eq!(contexts.temporary_len(), 2);
        drop(next);
        assert!(catalog.release_tab(&tab("tab-a")));
        assert_eq!(contexts.release_tab(&catalog, &tab("tab-a")), 1);
        assert_eq!(contexts.temporary_len(), 1);
        assert!(catalog.release_tab(&tab("tab-b")));
        assert_eq!(contexts.release_tab(&catalog, &tab("tab-b")), 1);
        assert!(contexts.is_empty());
        assert_eq!(live.get(), 0);
    }

    #[test]
    fn the_human_default_has_one_persistent_child_context() {
        let root = TempRoot::new("human-default");
        let mut catalog = ProfileCatalog::new();
        let default = ProfileId::default_profile();
        let first = catalog
            .assign_tab(tab("tab-first"), owner("thread-a"), &default)
            .unwrap();
        let second = catalog
            .assign_tab(tab("tab-second"), owner("thread-b"), &default)
            .unwrap();
        let factory = FakeFactory::new();
        let paths = factory.named_paths.clone();
        let mut contexts = BrowserContexts::new(ContextRoot::new(root.path()).unwrap(), factory);

        let a = contexts.named(&catalog, &first).unwrap();
        let b = contexts.named(&catalog, &second).unwrap();
        assert_eq!(a.id, b.id);
        assert_eq!(contexts.named_len(), 1);
        let canonical = std::fs::canonicalize(root.path()).unwrap();
        let expected = canonical.join(StorageId::for_profile(&default).as_str());
        assert_eq!(paths.borrow().as_slice(), std::slice::from_ref(&expected));
        assert_ne!(expected, canonical);
        assert_eq!(expected.parent(), Some(canonical.as_path()));
    }

    #[test]
    fn named_and_temporary_do_not_cross_profile_kinds() {
        let root = TempRoot::new("kinds");
        let mut catalog = ProfileCatalog::new();
        let launcher = ProfileId::default_profile();
        let launcher_lease = catalog
            .assign_tab(tab("tab-launcher"), owner("thread-a"), &launcher)
            .unwrap();
        let work = add_persistent(&mut catalog, "work", "thread-a");
        let work_lease = catalog
            .assign_tab(tab("tab-work"), owner("thread-a"), &work)
            .unwrap();
        let isolated = add_isolated(&mut catalog, "isolated", "thread-a", "tab-isolated");
        let isolated_lease = catalog
            .assign_tab(tab("tab-isolated"), owner("thread-a"), &isolated)
            .unwrap();
        let factory = FakeFactory::new();
        let mut contexts = BrowserContexts::new(ContextRoot::new(root.path()).unwrap(), factory);

        assert!(contexts.named(&catalog, &launcher_lease).is_ok());
        assert_eq!(
            contexts.temporary(&catalog, &work_lease).unwrap_err(),
            ContextError::NotIsolated
        );
        assert_eq!(
            contexts.named(&catalog, &isolated_lease).unwrap_err(),
            ContextError::NotPersistent
        );
    }

    #[test]
    fn a_switched_lease_is_stale_for_both_contexts() {
        let root = TempRoot::new("stale");
        let mut catalog = ProfileCatalog::new();
        let work = add_persistent(&mut catalog, "work", "thread-a");
        let next = add_persistent(&mut catalog, "next", "thread-a");
        let old = catalog
            .assign_tab(tab("tab-a"), owner("thread-a"), &work)
            .unwrap();
        let new = catalog.switch_tab(&tab("tab-a"), &next).unwrap();
        let factory = FakeFactory::new();
        let mut contexts = BrowserContexts::new(ContextRoot::new(root.path()).unwrap(), factory);

        assert_eq!(
            contexts.named(&catalog, &old).unwrap_err(),
            ContextError::StaleLease
        );
        assert_eq!(
            contexts.temporary(&catalog, &old).unwrap_err(),
            ContextError::StaleLease
        );
        assert!(contexts.named(&catalog, &new).is_ok());
    }

    #[test]
    fn a_factory_failure_does_not_fall_back_to_anything_else() {
        let root = TempRoot::new("failure");
        let mut catalog = ProfileCatalog::new();
        let work = add_persistent(&mut catalog, "work", "thread-a");
        let lease = catalog
            .assign_tab(tab("tab-a"), owner("thread-a"), &work)
            .unwrap();
        let isolated = add_isolated(&mut catalog, "isolated", "thread-a", "tab-b");
        let isolated_lease = catalog
            .assign_tab(tab("tab-b"), owner("thread-a"), &isolated)
            .unwrap();
        let mut factory = FakeFactory::new();
        factory.fail_named = true;
        factory.fail_temporary = true;
        let mut contexts = BrowserContexts::new(ContextRoot::new(root.path()).unwrap(), factory);

        assert_eq!(
            contexts.named(&catalog, &lease).unwrap_err(),
            ContextError::CreateFailed
        );
        assert_eq!(
            contexts.temporary(&catalog, &isolated_lease).unwrap_err(),
            ContextError::CreateFailed
        );
        assert!(contexts.is_empty());

        let mut factory = FakeFactory::new();
        factory.fail_named = false;
        factory.fail_temporary = false;
        let mut contexts = BrowserContexts::new(ContextRoot::new(root.path()).unwrap(), factory);
        assert!(contexts.named(&catalog, &lease).is_ok());
        assert!(contexts.temporary(&catalog, &isolated_lease).is_ok());
    }

    #[test]
    fn release_all_and_drop_release_every_context() {
        let root = TempRoot::new("release");
        let mut catalog = ProfileCatalog::new();
        let work = add_persistent(&mut catalog, "work", "thread-a");
        let work_lease = catalog
            .assign_tab(tab("tab-a"), owner("thread-a"), &work)
            .unwrap();
        let isolated = add_isolated(&mut catalog, "isolated", "thread-a", "tab-b");
        let isolated_lease = catalog
            .assign_tab(tab("tab-b"), owner("thread-a"), &isolated)
            .unwrap();
        let factory = FakeFactory::new();
        let live = factory.live.clone();
        let mut contexts = BrowserContexts::new(ContextRoot::new(root.path()).unwrap(), factory);
        let named = contexts.named(&catalog, &work_lease).unwrap();
        let temporary = contexts.temporary(&catalog, &isolated_lease).unwrap();
        drop(named);
        drop(temporary);
        assert_eq!(live.get(), 2);
        assert_eq!(contexts.release_all(), 2);
        assert!(contexts.is_empty());
        assert_eq!(live.get(), 0);

        let mut contexts =
            BrowserContexts::new(ContextRoot::new(root.path()).unwrap(), FakeFactory::new());
        let named = contexts.named(&catalog, &work_lease).unwrap();
        drop(named);
        drop(contexts);
        assert_eq!(live.get(), 0);
    }

    #[test]
    fn a_named_path_is_one_component_under_the_canonical_root() {
        let root = TempRoot::new("path");
        let canonical = std::fs::canonicalize(root.path()).unwrap();
        let context_root = ContextRoot::new(root.path()).unwrap();
        assert_eq!(context_root.canonical(), canonical);
        let storage = StorageId::for_profile(&profile("work"));
        let path = context_root.named_path(&storage).unwrap();
        assert_eq!(path.parent(), Some(canonical.as_path()));
        assert!(path.starts_with(&canonical));
        assert_ne!(
            path.file_name().and_then(|name| name.to_str()),
            Some("panels")
        );
        assert!(!path.exists());
    }

    #[test]
    fn a_named_path_refuses_a_symlink_that_leaves_the_root() {
        let root = TempRoot::new("escape-root");
        let outside = TempRoot::new("escape-outside");
        let storage = StorageId::parse("tb-browser-profile-v1-escape").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(outside.path(), root.path().join(storage.as_str())).unwrap();
        #[cfg(not(unix))]
        std::fs::create_dir(root.path().join(storage.as_str())).unwrap();

        let context_root = ContextRoot::new(root.path()).unwrap();
        #[cfg(unix)]
        assert_eq!(
            context_root.named_path(&storage),
            Err(PathError::PathEscapesRoot)
        );
        #[cfg(not(unix))]
        assert!(context_root.named_path(&storage).is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn a_named_path_refuses_a_symlink_inside_the_root() {
        let root = TempRoot::new("inside-link");
        let target = root.path().join("other-profile");
        std::fs::create_dir(&target).unwrap();
        let storage = StorageId::parse("tb-browser-profile-v1-inside").unwrap();
        std::os::unix::fs::symlink(&target, root.path().join(storage.as_str())).unwrap();
        let context_root = ContextRoot::new(root.path()).unwrap();
        assert_eq!(
            context_root.named_path(&storage),
            Err(PathError::PathUnavailable)
        );
    }

    #[test]
    fn a_named_path_refuses_a_file_and_missing_or_file_roots() {
        let root = TempRoot::new("file-root");
        let file = root.path().join("tb-browser-profile-v1-file");
        std::fs::write(&file, b"not a directory").unwrap();
        let context_root = ContextRoot::new(root.path()).unwrap();
        let storage = StorageId::parse("tb-browser-profile-v1-file").unwrap();
        assert_eq!(
            context_root.named_path(&storage),
            Err(PathError::PathUnavailable)
        );

        let missing = TempRoot::new("missing-root");
        let missing = missing.path().join("does-not-exist");
        assert_eq!(ContextRoot::new(&missing), Err(PathError::RootUnavailable));

        let file_root = TempRoot::new("file-as-root");
        let file_root_path = file_root.path().join("profile-file");
        std::fs::write(&file_root_path, b"file").unwrap();
        assert_eq!(
            ContextRoot::new(&file_root_path),
            Err(PathError::RootNotDirectory)
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_symlinked_root_is_canonicalized() {
        let root = TempRoot::new("root-link");
        let parent = TempRoot::new("root-link-parent");
        let link = parent.path().join("profile-link");
        std::os::unix::fs::symlink(root.path(), &link).unwrap();
        let context_root = ContextRoot::new(&link).unwrap();
        assert_eq!(
            context_root.canonical(),
            std::fs::canonicalize(root.path()).unwrap()
        );
        let _ = std::fs::remove_file(link);
    }
}

//! The pinned CEF adapter for [`super::browser_contexts::ContextFactory`].
//!
//! [`CefProfileFactory`] creates the two `cef::RequestContext` kinds the
//! browser-profile seam needs:
//!
//! - **Named:** a persistent context whose `RequestContextSettings.cache_path`
//!   is one app-owned [`StorageId`] directly under the canonical launcher
//!   profile root, with `persist_session_cookies = 1`.
//! - **Temporary:** CEF's default settings, which mean an empty `cache_path`,
//!   no persisted session cookies and an in-memory profile.
//!
//! The root is the canonical `ContextRoot` of `web_runtime::Layout::profile()`,
//! which is also the path `mac/host.rs` gives CEF as `root_cache_path`. Construct
//! this factory only after those two paths are the same canonical directory and
//! Chromium reports ready; context creation belongs on the browser UI thread,
//! which is the app's main thread here.
//!
//! # Fail closed, never share the default
//!
//! Every check below is a `None`, not a fallback. A named path must be one
//! app-owned `StorageId` child of the canonical root, must be valid UTF-8 with
//! no NUL, must be owned by the current user (as must the root), must not be a
//! symlink, and, after creation, CEF's reported `cache_path` must still equal
//! that exact path. A temporary context must not be the global context and its
//! reported `cache_path` must be empty. This module never calls
//! `request_context_get_global_context()` or
//! `request_context_cef_create_context_shared()`.
//!
//! The existing default browser context, the Convex context, patch pages, link
//! handling, file storage and sealed pages keep their present paths. The
//! default is passed into [`super::browser_contexts::BrowserContexts`] as
//! `default_shared`; this adapter never creates, replaces or stores it.
//!
//! This file does not make directories or delete anything, does not read
//! cookies, passwords or headers, and adds no request handler, network
//! extension, import, browser launch, installer or command. CEF may create the
//! named cache directory as part of a successful context creation; callers
//! must not do that under the real launcher profile until the signed-CEF
//! isolation evidence below exists.
//!
//! # What is still conditional on real signed-CEF evidence
//!
//! These calls are the pinned CEF 156.0.31 semantics, not a proof that per-
//! profile isolation works. A real signed build must still show, using a
//! disposable test root, that two named contexts under the same
//! `root_cache_path` cannot read each other's cookies, localStorage or service
//! workers; that a temporary context reads neither; that
//! `persist_session_cookies = 1` survives a restart only for the intended
//! named profile; and that releasing all pages and contexts before CEF
//! shutdown makes the directories safe to remove. Until then, keep named
//! creation on a dedicated test root rather than the user's real profile.

use std::io::ErrorKind;
use std::os::unix::fs::MetadataExt as _;
use std::path::{Path, PathBuf};

use cef::{CefString, ImplRequestContext as _, RequestContext, RequestContextSettings};
use threadbear_core::browser_data::StorageId;

use super::browser_contexts::{ContextFactory, ContextRoot};

/// The pinned CEF implementation of [`ContextFactory`]. It owns no registry
/// and no global: [`super::browser_contexts::BrowserContexts`] owns the handles.
pub(crate) struct CefProfileFactory {
    root: ContextRoot,
}

impl CefProfileFactory {
    /// Uses the same root as the `BrowserContexts` that will own this factory.
    pub(crate) fn new(root: &ContextRoot) -> Self {
        Self { root: root.clone() }
    }

    /// Re-validates a path the seam built, so the adapter is safe even if a
    /// future caller passes one directly. `ContextRoot::named_path` supplies
    /// the root, parent, symlink and canonicalization checks; the parse here
    /// keeps the component to the app-owned `StorageId` naming scheme.
    fn checked_named_path(&self, cache_path: &Path) -> Option<PathBuf> {
        let name = cache_path.file_name()?.to_str()?;
        let storage = StorageId::parse(name).ok()?;
        let expected = self.root.named_path(&storage).ok()?;
        if expected != cache_path {
            return None;
        }

        // CEF turns this into UTF-16. A lossy conversion could name another
        // directory, so refuse bytes that cannot round-trip as text.
        let encoded = expected.to_str()?;
        if encoded.is_empty() || encoded.as_bytes().contains(&0) {
            return None;
        }

        self.check_root_owner()?;
        self.check_existing_path(&expected)?;
        Some(expected)
    }

    fn check_root_owner(&self) -> Option<()> {
        let metadata = std::fs::symlink_metadata(self.root.canonical()).ok()?;
        if metadata.file_type().is_symlink()
            || !metadata.is_dir()
            || metadata.uid() != effective_uid()
        {
            return None;
        }
        Some(())
    }

    fn check_existing_path(&self, path: &Path) -> Option<()> {
        // A missing directory is allowed: CEF creates it on a successful
        // named context, and the parent's real test decides when that may
        // happen under the launcher profile. An existing one must resolve to
        // itself directly under the root.
        match std::fs::symlink_metadata(path) {
            Ok(metadata) => {
                if metadata.file_type().is_symlink()
                    || !metadata.is_dir()
                    || metadata.uid() != effective_uid()
                {
                    return None;
                }
                let resolved = std::fs::canonicalize(path).ok()?;
                if resolved != path || resolved.parent() != Some(self.root.canonical()) {
                    return None;
                }
            }
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(_) => return None,
        }
        Some(())
    }
}

fn effective_uid() -> u32 {
    // SAFETY: geteuid has no preconditions and always returns the effective
    // user id of this process.
    unsafe { libc::geteuid() }
}

/// CEF must report the exact path it was asked for, not the global default or
/// a cleaned-up sibling. If it created the directory, it must still be the
/// current user's ordinary directory directly under the root.
fn verify_named_context(context: &RequestContext, expected: &Path) -> bool {
    if context.is_global() != 0 {
        return false;
    }
    let actual = CefString::from(&context.cache_path()).to_string();
    if Path::new(&actual) != expected {
        return false;
    }
    match std::fs::symlink_metadata(expected) {
        Ok(metadata) => {
            !metadata.file_type().is_symlink()
                && metadata.is_dir()
                && metadata.uid() == effective_uid()
        }
        Err(error) => error.kind() == ErrorKind::NotFound,
    }
}

/// A temporary context is CEF's in-memory mode only: not the global context
/// and no cache path at all.
fn verify_temporary_context(context: &RequestContext) -> bool {
    context.is_global() == 0 && CefString::from(&context.cache_path()).as_slice().is_none()
}

impl ContextFactory for CefProfileFactory {
    type Handle = RequestContext;

    fn create_named(&mut self, cache_path: &Path) -> Option<Self::Handle> {
        let cache_path = self.checked_named_path(cache_path)?;
        let cache = cache_path.to_str()?;
        let mut settings = RequestContextSettings::default();
        settings.cache_path = CefString::from(cache);
        // A failed CefString conversion leaves an empty path, which would
        // silently create an incognito context. Refuse that, then check the
        // created context's reported path again below.
        if settings.cache_path.as_slice().is_none() {
            return None;
        }
        settings.persist_session_cookies = 1;
        let context = cef::request_context_create_context(Some(&settings), None)?;
        verify_named_context(&context, &cache_path).then_some(context)
    }

    fn create_temporary(&mut self) -> Option<Self::Handle> {
        // Default settings: empty cache_path and zero persist flag. No
        // handler means no added cookie, password, header or network access.
        let settings = RequestContextSettings::default();
        let context = cef::request_context_create_context(Some(&settings), None)?;
        verify_temporary_context(&context).then_some(context)
    }
}

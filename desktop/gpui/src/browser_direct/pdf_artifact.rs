// The private staging file for one agent PDF capture.
//
// CEF's PrintToPDF takes a path and writes the finished document there. It
// has no cancel call, no partial-write callback and no in-memory result, so
// this module owns the destination from before dispatch until the one CEF
// callback is dealt with. A deadline never deletes the file: the print job
// may still be writing it. A late callback is checked and cleaned once, and
// is never turned into an artifact. Chromium's POSIX base::WriteFile uses
// `creat(path, 0666)`: an existing regular file is truncated in place, so the
// pre-created inode and its 0600 mode survive, but a symlink would be
// followed and a removed name recreated. `verify_before_dispatch` and the
// post-callback identity check close those two gaps.
//
// Adapted from Orca 1d0435cbba5ac4665fe71b2db2e3486fb2920005:
//   * src/main/browser/cdp/commands/cdp-print-to-pdf.ts: the bounded
//     PrintToPDF options, a per-print lifetime and a size ceiling. Orca
//     keeps the PDF in memory with a 256 MiB ceiling; the existing Browser
//     transport here is smaller, so MAX_PDF_BYTES is 16 MiB.
//   * src/main/browser/guest-lifecycle/prompts/browser-print-viewers.ts:
//     one print per page and owner, no second render while one waits, a
//     release that forgets only the owner's print, and expiry cleanup.
//   * src/main/lib/html-to-pdf.ts: exclusive creation, a bounded export,
//     cleanup in a finally path, and unlink without following a swapped
//     symlink.
// Copyright (c) 2026 Lovecast Inc. (MIT; see ORCA-LICENSE).
//
// The path never leaves this module or the GPUI request. Callers get the
// checked bytes and page count, not a path, handle or URL.
use std::collections::HashSet;
use std::fs::{self, Metadata};
use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{sync_channel, Receiver, SyncSender};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, SystemTime};
use threadbear_core::private_file;

/// One PDF, before base64. The existing tool transport and Browser
/// completion budget stay well inside this; an over-limit print is refused
/// and its staging file is removed.
pub(super) const MAX_PDF_BYTES: u64 = 16 * 1024 * 1024;
/// A PDF this long is not one CEF would produce for a page; refuse rather
/// than trust an invented count.
const MAX_PDF_PAGES: usize = 10_000;
/// Abandoned app-named staging folders older than this may be swept. This is
/// deliberately far past any request deadline: CEF cannot cancel a job, so a
/// deadline must not reclaim bytes it may still be writing.
const STALE_STAGE_AGE: Duration = Duration::from_secs(24 * 60 * 60);

/// Stages a live job in this process still owns. A stale sweep skips these,
/// even after a day: a callback that never arrives must not lose bytes that
/// CEF may still be writing. A later app run starts with this empty.
static ACTIVE_STAGES: OnceLock<Mutex<HashSet<PathBuf>>> = OnceLock::new();

fn active_stages() -> MutexGuard<'static, HashSet<PathBuf>> {
    let stages = ACTIVE_STAGES.get_or_init(|| Mutex::new(HashSet::new()));
    match stages.lock() {
        Ok(stages) => stages,
        Err(poisoned) => poisoned.into_inner(),
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum PdfError {
    Unavailable,
    NotPrivate,
    NotRegular,
    WrongFile,
    TooLarge,
    NotPdf,
    NoPages,
    Io,
}

impl PdfError {
    /// Safe for an agent: no path, URL or page content.
    pub(super) fn said(self) -> &'static str {
        match self {
            Self::Unavailable => "The PDF staging folder is unavailable.",
            Self::NotPrivate => "The PDF staging folder or file isn't private to this user.",
            Self::NotRegular => "The PDF result wasn't a regular file.",
            Self::WrongFile => "The PDF result wasn't the file this request created.",
            Self::TooLarge => "The PDF was too large.",
            Self::NotPdf => "The result wasn't a complete PDF.",
            Self::NoPages => "The PDF had no pages.",
            Self::Io => "The PDF result could not be read.",
        }
    }
}

impl std::fmt::Display for PdfError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.said())
    }
}

impl std::error::Error for PdfError {}

impl From<std::io::Error> for PdfError {
    fn from(_: std::io::Error) -> Self {
        Self::Io
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct FileId {
    dev: u64,
    ino: u64,
}

#[cfg(unix)]
fn file_id(meta: &Metadata) -> FileId {
    use std::os::unix::fs::MetadataExt as _;
    FileId {
        dev: meta.dev(),
        ino: meta.ino(),
    }
}

#[cfg(not(unix))]
fn file_id(_: &Metadata) -> FileId {
    FileId { dev: 0, ino: 0 }
}

#[cfg(unix)]
fn this_user() -> u32 {
    // SAFETY: geteuid has no arguments and cannot fail.
    unsafe { libc::geteuid() }
}

/// Owner-only, with no group or other permission bits at all.
#[cfg(unix)]
fn private_meta(meta: &Metadata) -> bool {
    use std::os::unix::fs::MetadataExt as _;
    meta.uid() == this_user() && meta.mode() & 0o077 == 0
}

#[cfg(not(unix))]
fn private_meta(_: &Metadata) -> bool {
    true
}

/// One request's staging folder and file. It is created before dispatch and
/// never reused. `finish` reads the checked bytes and removes the folder;
/// `cleanup` does the removal alone.
#[derive(Debug)]
pub(super) struct PdfStage {
    dir: PathBuf,
    path: PathBuf,
    id: FileId,
    cleaned: bool,
}

impl PdfStage {
    /// Make a fresh folder and empty file under `root` (the app's own
    /// Chromium data folder, never a caller's path). The file exists before
    /// CEF is asked to write it, so its device and inode can be recorded and
    /// checked after the callback.
    pub(super) fn create(root: &Path) -> Result<Self, PdfError> {
        private_file::dir(root)?;
        let root_meta = fs::symlink_metadata(root)?;
        if !root_meta.is_dir() || !private_meta(&root_meta) {
            return Err(PdfError::NotPrivate);
        }
        sweep_stale(root);

        let dir = private_file::staging_dir(root, "pdf-")?;

        let path = dir.join("document.pdf");
        let file = match private_file::create_exclusive(&path) {
            Ok(file) => file,
            Err(e) => {
                let _ = fs::remove_dir(&dir);
                return Err(e.into());
            }
        };
        let meta = match file.metadata() {
            Ok(meta) => meta,
            Err(e) => {
                let _ = fs::remove_file(&path);
                let _ = fs::remove_dir(&dir);
                return Err(e.into());
            }
        };
        if !meta.is_file() || !private_meta(&meta) {
            let _ = fs::remove_file(&path);
            let _ = fs::remove_dir(&dir);
            return Err(PdfError::NotPrivate);
        }
        active_stages().insert(dir.clone());
        Ok(Self {
            dir,
            path,
            id: file_id(&meta),
            cleaned: false,
        })
    }

    /// The one path given to CEF. It never leaves this module or the print
    /// dispatch.
    pub(super) fn path(&self) -> &Path {
        &self.path
    }

    /// Re-check immediately before CEF is asked to write. Chromium's POSIX
    /// `base::WriteFile` uses `creat(path, 0666)`: an existing regular file is
    /// truncated in place (same inode, mode kept), but a swapped symlink would
    /// be followed and a removed name recreated with a new inode. This opens
    /// the exact recorded file for writing without following a link, proving
    /// it is still ours and writable at dispatch. A same-user replacement
    /// after this point is caught by the post-callback identity check.
    pub(super) fn verify_before_dispatch(&self) -> Result<(), PdfError> {
        let meta = fs::symlink_metadata(&self.path)?;
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err(PdfError::NotRegular);
        }
        if !private_meta(&meta) || file_id(&meta) != self.id {
            return Err(PdfError::WrongFile);
        }
        let file = private_file::preflight_write(&self.path)?;
        let opened = file.metadata()?;
        if !opened.is_file() || !private_meta(&opened) || file_id(&opened) != self.id {
            return Err(PdfError::WrongFile);
        }
        Ok(())
    }

    /// Read and check the callback's file, then remove the staging folder.
    /// Bytes are returned only after every check holds.
    pub(super) fn finish(mut self) -> Result<PdfBytes, PdfError> {
        let result = self.read();
        self.cleanup();
        result
    }

    pub(super) fn cleanup(&mut self) {
        if self.cleaned {
            return;
        }
        self.cleaned = true;
        active_stages().remove(&self.dir);
        // Remove only the entry this request created. A path replaced by a
        // symlink or another inode is left alone: it isn't ours to delete.
        // The directory was made by this request; remove it only when it is
        // now empty, so an unexpected second entry is not traversed or
        // deleted recursively.
        if fs::symlink_metadata(&self.path).is_ok_and(|meta| {
            !meta.file_type().is_symlink() && meta.is_file() && file_id(&meta) == self.id
        }) {
            let _ = fs::remove_file(&self.path);
        }
        let _ = fs::remove_dir(&self.dir);
    }

    fn read(&self) -> Result<PdfBytes, PdfError> {
        let path_meta = fs::symlink_metadata(&self.path)?;
        if path_meta.file_type().is_symlink() || !path_meta.is_file() {
            return Err(PdfError::NotRegular);
        }
        if !private_meta(&path_meta) || file_id(&path_meta) != self.id {
            return Err(PdfError::WrongFile);
        }
        if path_meta.len() > MAX_PDF_BYTES {
            return Err(PdfError::TooLarge);
        }

        let file = private_file::open_private(&self.path)?;
        let meta = file.metadata()?;
        if !meta.is_file() || !private_meta(&meta) || file_id(&meta) != self.id {
            return Err(PdfError::WrongFile);
        }
        if meta.len() > MAX_PDF_BYTES {
            return Err(PdfError::TooLarge);
        }
        let mut data = Vec::with_capacity(meta.len() as usize);
        file.take(MAX_PDF_BYTES + 1).read_to_end(&mut data)?;
        if data.len() as u64 > MAX_PDF_BYTES {
            return Err(PdfError::TooLarge);
        }
        if data.len() as u64 != meta.len() {
            return Err(PdfError::Io);
        }
        let pages = pdf_pages(&data)?;
        Ok(PdfBytes { data, pages })
    }

    #[cfg(test)]
    fn remains(&self) -> bool {
        self.path.exists()
    }
}

/// A complete, checked PDF and its page count. Deliberately no path.
#[derive(Debug)]
pub(super) struct PdfBytes {
    data: Vec<u8>,
    pages: usize,
}

impl PdfBytes {
    pub(super) fn data(self) -> Vec<u8> {
        self.data
    }

    pub(super) fn pages(&self) -> usize {
        self.pages
    }
}

/// What CEF reported. The path is checked only against the staging file the
/// job created; it is never used to read or return anything else.
pub(super) struct CefDone {
    pub(super) path: Option<String>,
    pub(super) ok: bool,
}

struct JobState {
    stage: Option<PdfStage>,
    tx: Option<SyncSender<CefDone>>,
    abandoned: bool,
    delivered: bool,
}

impl JobState {
    fn cleanup(&mut self) {
        if let Some(mut stage) = self.stage.take() {
            stage.cleanup();
        }
    }
}

/// The shared state between one GPUI request and CEF's one callback.
#[derive(Clone)]
pub(super) struct PdfJob {
    state: Arc<Mutex<JobState>>,
}

impl Drop for PdfJob {
    fn drop(&mut self) {
        // A request future can be dropped after the callback delivered but
        // before it read the bytes. The callback is done, so this is the one
        // safe moment to clean without racing CEF's writer.
        if Arc::strong_count(&self.state) != 1 {
            return;
        }
        let mut state = self.state();
        if state.delivered {
            state.cleanup();
        }
    }
}

impl PdfJob {
    pub(super) fn create(stage: PdfStage) -> (Self, Receiver<CefDone>) {
        let (tx, rx) = sync_channel(1);
        (
            Self {
                state: Arc::new(Mutex::new(JobState {
                    stage: Some(stage),
                    tx: Some(tx),
                    abandoned: false,
                    delivered: false,
                })),
            },
            rx,
        )
    }

    fn state(&self) -> MutexGuard<'_, JobState> {
        match self.state.lock() {
            Ok(state) => state,
            Err(poisoned) => poisoned.into_inner(),
        }
    }

    /// CEF's callback, called exactly once. If the request stopped waiting,
    /// this is where the retained staging file is finally cleaned.
    pub(super) fn cef_finished(&self, path: Option<String>, ok: bool) {
        let mut state = self.state();
        if state.abandoned {
            state.cleanup();
            return;
        }
        let Some(tx) = state.tx.take() else {
            if !state.delivered {
                state.cleanup();
            }
            return;
        };
        // Holding the lock across the send closes the timeout race: a waiter
        // either sees `delivered` or the callback sees `abandoned`.
        if tx.send(CefDone { path, ok }).is_ok() {
            state.delivered = true;
        } else {
            state.cleanup();
        }
    }

    /// The request stopped waiting (deadline, cancellation, closed page).
    /// Do not delete here: CEF may still be writing. If the callback already
    /// delivered, cleanup now; otherwise the callback cleans when it comes.
    pub(super) fn abandon(&self) {
        let mut state = self.state();
        state.abandoned = true;
        state.tx.take();
        if state.delivered {
            state.cleanup();
        }
    }

    /// The dispatch itself failed, so CEF never owned the path. Remove it
    /// now rather than retaining it for a callback that cannot come.
    pub(super) fn discard(&self) {
        let mut state = self.state();
        state.abandoned = true;
        state.tx.take();
        state.cleanup();
    }

    /// Take the checked file after a delivered callback.
    pub(super) fn finish(&self) -> Result<PdfBytes, PdfError> {
        let stage = {
            let mut state = self.state();
            if state.abandoned {
                return Err(PdfError::Unavailable);
            }
            state.tx.take();
            state.stage.take()
        };
        stage.ok_or(PdfError::Unavailable)?.finish()
    }

    #[cfg(test)]
    fn stage_remains(&self) -> bool {
        self.state().stage.as_ref().is_some_and(PdfStage::remains)
    }
}

/// Sweep app-named staging folders older than a day. Only names this module
/// makes, only real folders, and only at the start of another PDF; the
/// deadline path never calls this.
fn sweep_stale(root: &Path) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    let active = active_stages().clone();
    let now = SystemTime::now();
    for entry in entries.flatten() {
        if !is_stage_name(&entry.file_name().to_string_lossy()) {
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(entry.path()) else {
            continue;
        };
        if meta.file_type().is_symlink() || !meta.is_dir() || !private_meta(&meta) {
            continue;
        }
        if active.contains(&entry.path()) {
            continue;
        }
        let old = meta
            .modified()
            .ok()
            .and_then(|m| now.duration_since(m).ok())
            .is_some_and(|age| age > STALE_STAGE_AGE);
        if old {
            // `remove_dir_all` does not follow a symlink swapped in partway;
            // the name and private folder checks above keep this to our own
            // abandoned staging roots.
            let _ = fs::remove_dir_all(entry.path());
        }
    }
}

/// `pdf-<pid>-<hex nanos>-<count>`, as `PdfStage::create` names them.
fn is_stage_name(name: &str) -> bool {
    let Some(rest) = name.strip_prefix("pdf-") else {
        return false;
    };
    let parts: Vec<&str> = rest.split('-').collect();
    parts.len() == 3
        && !parts.iter().any(|part| part.is_empty())
        && parts[0].bytes().all(|b| b.is_ascii_digit())
        && parts[1].bytes().all(|b| b.is_ascii_hexdigit())
        && parts[2].bytes().all(|b| b.is_ascii_digit())
}

/// Check the actual PDF bytes: header, final EOF marker, and at least one
/// page. This is a structural check, not a full PDF parse, and it never
/// trusts the callback's success flag alone.
fn pdf_pages(data: &[u8]) -> Result<usize, PdfError> {
    if data.len() < 16 || !data.starts_with(b"%PDF-") {
        return Err(PdfError::NotPdf);
    }
    let version = &data[5..];
    if !version.first().is_some_and(u8::is_ascii_digit) || version.get(1) != Some(&b'.') {
        return Err(PdfError::NotPdf);
    }
    let mut end = data.len();
    while end > 0 && data[end - 1].is_ascii_whitespace() {
        end -= 1;
    }
    if end < 5 || data[end - 5..end] != b"%%EOF"[..] {
        return Err(PdfError::NotPdf);
    }

    let direct = count_page_objects(data);
    if direct > 0 {
        return (direct <= MAX_PDF_PAGES)
            .then_some(direct)
            .ok_or(PdfError::NoPages);
    }
    // Chromium's writer normally leaves direct page objects. If it used an
    // object stream instead, the page tree's /Count is the bounded fact we
    // can check without a full parser.
    let count = max_pdf_count(data);
    if count == 0 {
        return Err(PdfError::NoPages);
    }
    (count <= MAX_PDF_PAGES)
        .then_some(count)
        .ok_or(PdfError::NoPages)
}

fn count_page_objects(data: &[u8]) -> usize {
    let mut count = 0;
    let mut at = 0;
    while let Some(found) = find_bytes(&data[at..], b"/Type") {
        at += found + 5;
        let mut cursor = skip_space(data, at);
        if !data[cursor..].starts_with(b"/Page") {
            continue;
        }
        cursor += 5;
        // `/Pages` is the tree node, not a page.
        if data.get(cursor).is_some_and(|b| b.is_ascii_alphanumeric()) {
            continue;
        }
        count += 1;
    }
    count
}

fn max_pdf_count(data: &[u8]) -> usize {
    let mut greatest = 0;
    let mut at = 0;
    while let Some(found) = find_bytes(&data[at..], b"/Count") {
        at += found + 6;
        let cursor = skip_space(data, at);
        let mut end = cursor;
        while data.get(end).is_some_and(u8::is_ascii_digit) {
            end += 1;
        }
        if end > cursor {
            let mut value = 0usize;
            for digit in &data[cursor..end] {
                value = value
                    .saturating_mul(10)
                    .saturating_add(usize::from(digit - b'0'));
            }
            greatest = greatest.max(value);
        }
    }
    greatest
}

fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

fn skip_space(data: &[u8], mut at: usize) -> usize {
    while data.get(at).is_some_and(|b| b.is_ascii_whitespace()) {
        at += 1;
    }
    at
}

#[cfg(test)]
fn forget_active_stage_for_test(dir: &Path) {
    active_stages().remove(dir);
}

#[allow(
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "tests: a panic is the test's failure, with the line"
)]
#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt as _;
    use std::time::UNIX_EPOCH;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "tb-pdf-artifact-{name}-{}-{:x}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
        dir
    }

    fn fixture(pages: usize, padding: usize) -> Vec<u8> {
        let mut pdf = format!(
            "%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n\
             2 0 obj\n<< /Type /Pages /Kids [4 0 R] /Count {pages} >>\nendobj\n\
             3 0 obj\n<< /Length 0 >>\nstream\n\nendstream\nendobj\n"
        )
        .into_bytes();
        for page in 0..pages {
            pdf.extend_from_slice(
                format!(
                    "{} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\n",
                    4 + page
                )
                .as_bytes(),
            );
        }
        pdf.extend(std::iter::repeat_n(b' ', padding));
        pdf.extend_from_slice(b"\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n");
        pdf
    }

    fn write_fixture(stage: &PdfStage, bytes: &[u8]) {
        fs::write(stage.path(), bytes).unwrap();
    }

    #[test]
    fn a_complete_pdf_is_checked_and_the_folder_goes() {
        let root = scratch("ok");
        let stage = PdfStage::create(&root).unwrap();
        let dir = stage.dir.clone();
        write_fixture(&stage, &fixture(2, 32));
        stage.verify_before_dispatch().unwrap();
        let bytes = stage.finish().unwrap();
        assert_eq!(bytes.pages(), 2);
        assert!(bytes.data().starts_with(b"%PDF-1.4"));
        assert!(!dir.exists());
        assert_eq!(fs::read_dir(&root).unwrap().count(), 0);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn a_pdf_over_the_limit_is_refused_and_cleaned() {
        let root = scratch("limit");
        let stage = PdfStage::create(&root).unwrap();
        let dir = stage.dir.clone();
        let mut huge = fixture(1, 0);
        huge.resize((MAX_PDF_BYTES + 1) as usize, b'%');
        fs::write(stage.path(), huge).unwrap();
        assert_eq!(stage.finish().unwrap_err(), PdfError::TooLarge);
        assert!(!dir.exists());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn a_stage_that_is_no_longer_writable_is_refused_before_dispatch() {
        if this_user() == 0 {
            return;
        }
        let root = scratch("writable");
        let mut stage = PdfStage::create(&root).unwrap();
        fs::set_permissions(stage.path(), fs::Permissions::from_mode(0o400)).unwrap();
        assert_eq!(stage.verify_before_dispatch().unwrap_err(), PdfError::Io);
        stage.cleanup();
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn group_readable_or_replaced_bytes_are_refused() {
        let root = scratch("mode");
        let stage = PdfStage::create(&root).unwrap();
        write_fixture(&stage, &fixture(1, 0));
        fs::set_permissions(stage.path(), fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(stage.finish().unwrap_err(), PdfError::WrongFile);

        let root = scratch("identity");
        let stage = PdfStage::create(&root).unwrap();
        fs::remove_file(stage.path()).unwrap();
        fs::write(stage.path(), fixture(1, 0)).unwrap();
        assert_eq!(stage.finish().unwrap_err(), PdfError::WrongFile);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn a_symlink_is_not_followed_or_deleted_through() {
        let root = scratch("link");
        let stage = PdfStage::create(&root).unwrap();
        let other = root.join("elsewhere.pdf");
        fs::write(&other, fixture(1, 0)).unwrap();
        fs::remove_file(stage.path()).unwrap();
        std::os::unix::fs::symlink(&other, stage.path()).unwrap();
        assert_eq!(
            stage.verify_before_dispatch().unwrap_err(),
            PdfError::NotRegular
        );
        assert_eq!(stage.finish().unwrap_err(), PdfError::NotRegular);
        assert!(other.exists(), "the symlink target must be untouched");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn a_public_staging_root_is_refused() {
        let root = scratch("public");
        fs::set_permissions(&root, fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(PdfStage::create(&root).unwrap_err(), PdfError::NotPrivate);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn a_missing_or_broken_pdf_is_refused() {
        assert_eq!(pdf_pages(b"not a pdf").unwrap_err(), PdfError::NotPdf);
        let mut no_eof = fixture(1, 0);
        no_eof.truncate(no_eof.len() - 5);
        assert_eq!(pdf_pages(&no_eof).unwrap_err(), PdfError::NotPdf);
        let header_only = b"%PDF-1.4\n1 0 obj\n<< >>\nendobj\n%%EOF\n".to_vec();
        assert_eq!(pdf_pages(&header_only).unwrap_err(), PdfError::NoPages);
    }

    #[test]
    fn a_page_tree_count_is_used_when_page_objects_are_not_visible() {
        let data = b"%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n\
                     2 0 obj\n<< /Type /Pages /Kids [] /Count 4 >>\nendobj\n%%EOF\n";
        assert_eq!(pdf_pages(data).unwrap(), 4);
    }

    #[test]
    fn a_late_callback_cleans_a_retained_stage_exactly_once() {
        let root = scratch("late");
        let stage = PdfStage::create(&root).unwrap();
        let (job, rx) = PdfJob::create(stage);
        job.abandon();
        assert!(job.stage_remains(), "a deadline must not reclaim the file");
        assert!(rx.try_recv().is_err());
        job.cef_finished(Some("ignored".to_owned()), true);
        assert!(!job.stage_remains());
        // A duplicate callback has nothing to clean and cannot panic.
        job.cef_finished(Some("ignored".to_owned()), true);
        assert_eq!(fs::read_dir(&root).unwrap().count(), 0);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn a_callback_before_the_deadline_delivers_checked_bytes() {
        let root = scratch("deliver");
        let stage = PdfStage::create(&root).unwrap();
        write_fixture(&stage, &fixture(3, 8));
        let (job, rx) = PdfJob::create(stage);
        job.cef_finished(Some("document.pdf".to_owned()), true);
        let done = rx.try_recv().unwrap();
        assert!(done.ok);
        let bytes = job.finish().unwrap();
        assert_eq!(bytes.pages(), 3);
        assert_eq!(fs::read_dir(&root).unwrap().count(), 0);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn a_failed_callback_cleans_without_delivering() {
        let root = scratch("failed");
        let stage = PdfStage::create(&root).unwrap();
        let (job, rx) = PdfJob::create(stage);
        job.cef_finished(None, false);
        let done = rx.try_recv().unwrap();
        assert!(!done.ok);
        // The caller does not call finish for a failed callback.
        job.abandon();
        assert_eq!(fs::read_dir(&root).unwrap().count(), 0);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn only_old_stage_folders_are_swept_and_fresh_ones_stay() {
        let root = scratch("stale");
        let mut old = PdfStage::create(&root).unwrap();
        let old_dir = old.dir.clone();
        let mut fresh = PdfStage::create(&root).unwrap();
        let fresh_dir = fresh.dir.clone();
        let old_time = SystemTime::now() - STALE_STAGE_AGE - Duration::from_secs(60);
        std::fs::File::open(&old_dir)
            .unwrap()
            .set_times(std::fs::FileTimes::new().set_modified(old_time))
            .unwrap();
        forget_active_stage_for_test(&old_dir);
        sweep_stale(&root);
        assert!(!old_dir.exists());
        assert!(fresh_dir.exists());
        old.cleanup();
        fresh.cleanup();
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn a_live_stage_is_not_swept_even_when_it_is_old() {
        let root = scratch("live");
        let mut live = PdfStage::create(&root).unwrap();
        let dir = live.dir.clone();
        let old_time = SystemTime::now() - STALE_STAGE_AGE - Duration::from_secs(60);
        std::fs::File::open(&dir)
            .unwrap()
            .set_times(std::fs::FileTimes::new().set_modified(old_time))
            .unwrap();
        sweep_stale(&root);
        assert!(dir.exists(), "a live print still owns its bytes");
        live.cleanup();
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn only_app_named_private_stage_folders_are_eligible_for_the_stale_sweep() {
        let root = scratch("names");
        let mut stage = PdfStage::create(&root).unwrap();
        let name = stage.dir.file_name().unwrap().to_string_lossy().to_string();
        assert!(is_stage_name(&name));
        assert!(!is_stage_name("not-a-stage"));
        assert!(!is_stage_name("pdf-1-2"));
        assert!(!is_stage_name("pdf--2-3"));
        stage.cleanup();
        let _ = fs::remove_dir_all(root);
    }
}

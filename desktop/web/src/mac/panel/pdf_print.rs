// CEF's own PrintToPDF for the Browser panel.
//
// This is deliberately separate from a page's `window.print`: no print
// preview opens, no person is asked for a printer, and no script is
// evaluated. CEF renders the committed document into a PDF at the path the
// app gives it and reports the result only through
// CefPdfPrintCallback::OnPdfPrintFinished.
//
// CEF has no cancel call for an ongoing PrintToPDF. The callback is the only
// completion signal; dropping this callback object does not stop the job.
// The caller therefore owns the destination until the callback arrives,
// even after its own deadline, and must not delete it merely because it
// stopped waiting. `pdf_artifact` and `pdf_capture` in the GPUI crate keep
// that state.
//
// Pinned CEF e603d97dd5cb8b0e37d8f1daa2bc5c7eab1aa7a5:
//   include/cef_browser.h:241-251 (callback, UI thread),
//   include/cef_browser.h:538-548 (PrintToPDF path, settings, callback),
//   include/internal/cef_types.h:2873-3003 (CefPdfPrintSettings),
//   libcef/browser/printing/print_util.cc (whole PDF is rendered first, then
//   base::WriteFile and the callback; no cancellation or partial write).
// Chromium 156.0.8078.100 `base/files/file_util_posix.cc` implements that
// write with `creat(path, 0666)`: an existing regular file is truncated in
// place (same inode, existing 0600 mode kept), but a symlink is followed and a
// missing name is created fresh. The GPUI staging layer therefore creates the
// file first, checks it is the recorded owner-only inode and writable right
// before dispatch, and checks the same inode again after the callback.
use cef::*;
use std::os::raw::c_int;
use std::path::Path;
use std::sync::{Arc, Mutex};

type Done = Box<dyn FnOnce(Option<String>, bool) + Send>;

wrap_pdf_print_callback! {
    struct Callback {
        done: Arc<Mutex<Option<Done>>>,
    }

    impl PdfPrintCallback {
        fn on_pdf_print_finished(&self, path: Option<&CefString>, ok: c_int) {
            let done = match self.done.lock() {
                Ok(mut done) => done.take(),
                Err(poisoned) => poisoned.into_inner().take(),
            };
            if let Some(done) = done {
                done(path.map(ToString::to_string), ok != 0);
            }
        }
    }
}

/// The fixed CEF PDF settings for a conversation artifact.
///
/// Backgrounds and the page's own CSS page size are preferred, as Orca's
/// pinned `printForBrowserViewer` does. Every other setting stays at CEF's
/// documented default: portrait, scale 1.0, letter paper, default 1 cm
/// margins, no header/footer, all pages, no tagged PDF or outline. No
/// caller-supplied template or range reaches this.
pub(super) fn settings() -> PdfPrintSettings {
    PdfPrintSettings {
        print_background: 1,
        prefer_css_page_size: 1,
        ..Default::default()
    }
}

/// Ask CEF to render `path`. `done` runs on CEF's UI thread, once, with the
/// path CEF reports and its success flag. A path CEF cannot represent as
/// UTF-8 is refused before dispatch. The caller must keep the destination
/// owned until `done`, as CEF cannot cancel the job.
pub(super) fn print(
    host: &BrowserHost,
    path: &Path,
    done: impl FnOnce(Option<String>, bool) + Send + 'static,
) -> Result<(), String> {
    let path = path
        .to_str()
        .ok_or_else(|| "The PDF staging path isn't representable".to_owned())?;
    let target = CefString::from(path);
    let settings = settings();
    let mut callback = Callback::new(Arc::new(Mutex::new(Some(Box::new(done)))));
    host.print_to_pdf(Some(&target), Some(&settings), Some(&mut callback));
    Ok(())
}

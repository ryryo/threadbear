// CAP-04: one agent PDF from an existing embedded Browser tab, and its
// CAP-05 handoff as a checked, path-free payload for the Runner's private
// artifact store.
//
// The route reuses the same-tab capture ownership rather than a second
// capture engine: `CaptureLease` serializes the pane layout, the caller
// already holds the tab's `Busy` slot, and `current` rechecks that this is
// the same tab, document, input generation and ownership before dispatch and
// after CEF's callback. It never selects a tab, focuses a window, changes
// hidden/mute state, evaluates a caller script, calls `window.print`, starts
// an external program or opens a person's print dialog.
//
// Supported subset: one committed top-level HTTP(S) document, no PDF options,
// at most 16 MiB and 60 seconds, saved as a conversation artifact. A caller
// path, another tab's page, a protected/unknown closed-shadow document, a user
// holding control, or a page that changes before or after the callback is
// refused or yields no artifact.
//
// Adapted from Orca 1d0435cbba5ac4665fe71b2db2e3486fb2920005:
//   * cdp-print-to-pdf.ts: options limited to background and CSS page size,
//     and a bounded lifetime.
//   * browser-print-viewers.ts: one print for this page and owner until its
//     callback/release; a second render is refused, not queued.
//   * html-to-pdf.ts: the deadline and cleanup are separate, and the result
//     is checked before it is offered.
// Copyright (c) 2026 Lovecast Inc. (MIT; see ORCA-LICENSE).
use super::environment::CaptureLease;
use super::pdf_artifact::{PdfJob, PdfStage, MAX_PDF_BYTES};
use super::{denied, known_document, millis, Request, TabControl, REPLY_MARGIN_MS};
use gpui_kit::AsyncApp;
use serde_json::{json, Value};
use std::sync::mpsc::TryRecvError;
use std::time::Duration;
use threadbear_core::folders::base64_encode;
use threadbear_web::PanelPage;

pub(super) struct CapturePdf<'a> {
    pub(super) request: &'a Request,
    pub(super) page: &'a PanelPage,
    pub(super) control: &'a TabControl,
    pub(super) epoch: u64,
    pub(super) inputs: u64,
    pub(super) loads: u32,
    pub(super) address: &'a str,
    pub(super) hidden: bool,
    pub(super) muted: bool,
}

impl CapturePdf<'_> {
    fn current(&self) -> bool {
        !self.request.expired()
            && !self.page.loading()
            && !self.control.closed.get()
            && !self.control.human.get()
            && !self.control.annotating.get()
            && self.control.generation.get() == self.epoch
            && self.page.input_count() == self.inputs
            && self.page.loads() == self.loads
            && self.page.address() == self.address
            && self.page.hidden() == self.hidden
            && self.page.muted() == self.muted
    }

    pub(super) async fn run(self, cx: &AsyncApp) -> Value {
        if !self.current() {
            return denied("The page changed before the PDF could start.");
        }
        let Some(root) = pdf_root(cx) else {
            return denied("The PDF staging folder is unavailable.");
        };
        let page = self.page;
        let layout = page.environment_layout();
        let Ok(lease) = CaptureLease::begin_at(page.environment(), layout) else {
            return denied("The page's viewport is changing.");
        };
        let mut stage = match PdfStage::create(&root) {
            Ok(stage) => stage,
            Err(error) => return denied(error.said()),
        };
        if !self.current() {
            stage.cleanup();
            return denied("The page changed before the PDF could start.");
        }
        if let Err(error) = stage.verify_before_dispatch() {
            stage.cleanup();
            return denied(error.said());
        }
        let path = stage.path().to_path_buf();
        let expected = path.to_str().map(str::to_owned);
        let (job, rx) = PdfJob::create(stage);
        let callback = job.clone();
        if let Err(reason) = page.print_to_pdf(&path, move |path, ok| {
            callback.cef_finished(path, ok);
        }) {
            job.discard();
            return denied(&format!("The PDF could not start: {reason}."));
        }

        let deadline = self.request.deadline.saturating_sub(REPLY_MARGIN_MS);
        let done = loop {
            match rx.try_recv() {
                Ok(done) => break done,
                Err(TryRecvError::Empty) => {}
                Err(TryRecvError::Disconnected) => {
                    job.abandon();
                    return json!({"status":"outcome_unknown","reason":"The PDF result was lost."});
                }
            }
            if !self.current() {
                job.abandon();
                return json!({"status":"outcome_unknown","reason":"The page changed while its PDF was being made."});
            }
            if millis() >= deadline {
                // CEF cannot cancel. Keep the staging file owned by the job;
                // its late callback cleans it and never delivers an artifact.
                job.abandon();
                return json!({"status":"outcome_unknown","reason":"The PDF did not finish in time."});
            }
            cx.background_executor()
                .timer(Duration::from_millis(10))
                .await;
        };
        if !done.ok || done.path.as_deref() != expected.as_deref() {
            job.abandon();
            return json!({"status":"outcome_unknown","reason":"CEF could not print this page as a PDF."});
        }
        if !self.current() || !known_document(page, cx).await || !self.current() {
            job.abandon();
            return json!({"status":"outcome_unknown","reason":"The page changed before its PDF could be delivered."});
        }
        if !lease
            .finish_at(page.environment_layout())
            .is_ok_and(|capture| capture.valid)
        {
            job.abandon();
            return json!({"status":"outcome_unknown","reason":"The Browser pane changed while its PDF was being made."});
        }

        let checked = cx
            .background_executor()
            .spawn(async move {
                let pdf = job.finish()?;
                let pages = pdf.pages();
                let bytes = pdf.data();
                let length = bytes.len();
                Ok::<_, super::pdf_artifact::PdfError>((base64_encode(&bytes), pages, length))
            })
            .await;
        if !self.current() || millis() >= deadline {
            return json!({"status":"outcome_unknown","reason":"The Browser tab changed or the PDF expired before delivery."});
        }
        match checked {
            Ok((data, pages, bytes)) if bytes as u64 <= MAX_PDF_BYTES => {
                json!({"status":"done","pdf":{
                    "data":data,
                    "mimeType":"application/pdf",
                    "bytes":bytes,
                    "pages":pages,
                }})
            }
            Ok(_) => json!({"status":"outcome_unknown","reason":"The PDF was too large."}),
            Err(error) => {
                json!({"status":"outcome_unknown","reason":error.said()})
            }
        }
    }
}

/// The app's own Chromium data folder, never a Browser profile or a caller's
/// path. A missing runtime has no place to stage a PDF and is refused before
/// dispatch.
fn pdf_root(cx: &AsyncApp) -> Option<std::path::PathBuf> {
    cx.update(|cx| {
        crate::web_runtime::runtime(cx).and_then(|runtime| {
            runtime
                .read(cx)
                .layout
                .as_ref()
                .map(|layout| layout.root.join("browser-pdf"))
        })
    })
}

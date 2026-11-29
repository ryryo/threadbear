use super::environment::CaptureLease;
use super::full_capture::Limits;
use super::native_full_capture::{capture_full_page, PageVerifier, VerifiedPage};
use super::{denied, eval, known_document, Request, TabControl, IMAGE_LIMIT, REPLY_MARGIN_MS};
use gpui_kit::AsyncApp;
use serde_json::{json, Value};
use std::cell::Cell;
use std::future::Future;
use std::pin::Pin;
use threadbear_core::folders::{base64_encode, picture_size};
use threadbear_web::PanelPage;

thread_local! {
    // The tile composer holds a bounded but large RGBA image. Two different
    // tabs must not multiply that allocation even when both are writable.
    static CAPTURING: Cell<bool> = const { Cell::new(false) };
}

struct FullPageSlot;

impl Drop for FullPageSlot {
    fn drop(&mut self) {
        CAPTURING.set(false);
    }
}

pub(super) struct CapturePage<'a> {
    pub(super) request: &'a Request,
    pub(super) page: &'a PanelPage,
    pub(super) control: &'a TabControl,
    pub(super) world: i64,
    pub(super) epoch: u64,
    pub(super) inputs: u64,
    pub(super) loads: u32,
    pub(super) address: &'a str,
}

impl CapturePage<'_> {
    fn current(&self) -> bool {
        !self.request.expired()
            && !self.page.loading()
            && !self.control.closed.get()
            && !self.control.annotating.get()
            && self.control.generation.get() == self.epoch
            && self.page.input_count() == self.inputs
            && self.page.loads() == self.loads
            && self.page.address() == self.address
    }

    pub(super) async fn run(self, stamp: Value, cx: &AsyncApp) -> Value {
        if CAPTURING.replace(true) {
            return denied("A full-page capture is already in progress.");
        }
        let _slot = FullPageSlot;
        let page = self.page;
        let layout = page.environment_layout();
        let Ok(lease) = CaptureLease::begin_at(page.environment(), layout) else {
            return denied("The page's viewport is changing.");
        };
        let deadline = self.request.deadline.saturating_sub(REPLY_MARGIN_MS);
        let mut verifier = Verifier {
            target: self,
            stamp,
            hidden: page.hidden(),
            muted: page.muted(),
            cx,
        };
        let limits = Limits {
            max_tile_bytes: 2 * 1024 * 1024,
            ..Limits::default()
        };
        let image = match capture_full_page(page, &mut verifier, cx, deadline, limits).await {
            Ok(image) => image,
            Err(error) if error.attempted() => {
                return json!({"status":"outcome_unknown","reason":error.said()});
            }
            Err(error) => return denied(error.said()),
        };
        if verifier.verify().await.is_none()
            || !lease
                .finish_at(page.environment_layout())
                .is_ok_and(|capture| capture.valid)
        {
            return denied("The page changed before its image could be delivered.");
        }
        let (width, height) = image.dimensions();
        if image.png().len() > IMAGE_LIMIT / 4 * 3
            || picture_size(image.png()) != Some((width, height))
        {
            return denied("The full-page image exceeds the tool's delivery limit.");
        }
        let data = base64_encode(&image.into_png());
        json!({"status":"done","image":{"data":data,"mimeType":"image/png","width":width,"height":height}})
    }
}

struct Verifier<'a> {
    target: CapturePage<'a>,
    stamp: Value,
    hidden: bool,
    muted: bool,
    cx: &'a AsyncApp,
}

impl Verifier<'_> {
    fn still_in_place(&self) -> bool {
        self.target.current()
            && self.target.page.hidden() == self.hidden
            && self.target.page.muted() == self.muted
    }
}

impl PageVerifier for Verifier<'_> {
    fn verify<'a>(&'a mut self) -> Pin<Box<dyn Future<Output = Option<VerifiedPage>> + 'a>> {
        Box::pin(async move {
            let page = self.target.page;
            if !self.still_in_place() || !known_document(page, self.cx).await {
                return None;
            }
            let current = eval(
                page,
                self.target.world,
                r#"globalThis.threadbearDirect?.({action:"screenshot"}) ?? null"#,
                self.cx,
            )
            .await?;
            if !self.still_in_place() || current != self.stamp {
                return None;
            }
            Some(VerifiedPage {
                tab: self.target.epoch,
                document: u64::from(self.target.loads),
                frame: self.target.world.try_into().ok()?,
                device_pixel_ratio: current["scale"].as_f64()?,
            })
        })
    }
}

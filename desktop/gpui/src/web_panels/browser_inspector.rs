//! The human-only inspector for one embedded Browser page.
//!
//! This is the routing and lifetime half of the Browser inspector. Opening the
//! window itself is CEF's own `CefBrowserHost::ShowDevTools` on the exact
//! browser, called from the app's menu. There is no remote-debugging port, no
//! CDP request from an agent, no page script bridge and no approval bypass here.
//! The window CEF makes is associated with that one browser, so it cannot see
//! the app's chrome, a sealed preview, the Convex panel or another tab.
//!
//! Keeping the decision pure lets the fixture prove the selected page, refused
//! scopes and a closed tab without starting Chromium's inspector or taking a
//! real window's focus. The real CEF window needs a manual check on a Mac with
//! the web runtime (see `desktop/gpui/tests/browser_inspector.rs`).

/// The state the menu and fixture ask about.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Request<'a> {
    /// The conversation whose Browser pane is asking.
    pub(crate) thread: &'a str,
    /// The tab selected in that conversation's Browser, if any.
    pub(crate) selected: Option<&'a str>,
    /// The tab the action names.
    pub(crate) requested: &'a str,
    /// The conversation that owns `requested`, once the tab is found.
    pub(crate) tab_thread: Option<&'a str>,
    /// The tab has been closed, even if its page has not gone yet.
    pub(crate) closed: bool,
    /// The exact page exists and is ready for commands.
    pub(crate) page_ready: bool,
    /// The committed page address is an ordinary HTTP(S) one. A loading page
    /// or a requested `about:blank` is not promoted to a committed page.
    pub(crate) web: bool,
    /// The page was created as `PanelKind::Browser`, never a preview or Convex.
    pub(crate) browser_page: bool,
}

/// Why the inspector may not open for this request.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Refusal {
    RuntimeUnavailable,
    NoSuchTab,
    NotSelected,
    Closed,
    NotReady,
    NotWeb,
    NotBrowserPage,
    AgentChanging,
}

impl Refusal {
    /// A stable name for the automation dump and its fixture.
    #[cfg(any(test, feature = "automation"))]
    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::RuntimeUnavailable => "RuntimeUnavailable",
            Self::NoSuchTab => "NoSuchTab",
            Self::NotSelected => "NotSelected",
            Self::Closed => "Closed",
            Self::NotReady => "NotReady",
            Self::NotWeb => "NotWeb",
            Self::NotBrowserPage => "NotBrowserPage",
            Self::AgentChanging => "AgentChanging",
        }
    }
}

/// The one page the human is allowed to inspect.
pub(crate) fn route(request: Request<'_>) -> Result<(), Refusal> {
    if request.tab_thread != Some(request.thread) {
        return Err(Refusal::NoSuchTab);
    }
    if request.closed {
        return Err(Refusal::Closed);
    }
    if request.selected != Some(request.requested) {
        return Err(Refusal::NotSelected);
    }
    if !request.page_ready {
        return Err(Refusal::NotReady);
    }
    if !request.browser_page {
        return Err(Refusal::NotBrowserPage);
    }
    if !request.web {
        return Err(Refusal::NotWeb);
    }
    Ok(())
}

/// Which exact page owns the one inspector the human opened.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Owner {
    pub(crate) thread: String,
    pub(crate) tab: String,
    /// The `PanelPage` allocation. A tab's page never changes without the tab
    /// closing; the pointer keeps a late close from touching a replacement.
    pub(crate) page: usize,
}

/// The one inspector's ownership, kept apart from CEF so its lifecycle can be
/// tested without a browser. Opening a page returns the previous owner so the
/// caller can close exactly that page; leaving an offscreen page takes only
/// that page's owner. A page that stays placed but is covered by a menu or
/// popover is not a departure, so it keeps its inspector.
#[derive(Default)]
pub(crate) struct Lifecycle {
    owner: Option<Owner>,
}

impl Lifecycle {
    pub(crate) fn owner(&self) -> Option<&Owner> {
        self.owner.as_ref()
    }

    /// Makes `page` the inspector's owner. Returns the one it replaced.
    pub(crate) fn open(&mut self, thread: &str, tab: &str, page: usize) -> Option<Owner> {
        self.owner.replace(Owner {
            thread: thread.to_owned(),
            tab: tab.to_owned(),
            page,
        })
    }

    /// Takes the owner for one exact page, if that page still owns it.
    pub(crate) fn close_page(&mut self, thread: &str, tab: &str, page: usize) -> Option<Owner> {
        let same = self
            .owner
            .as_ref()
            .is_some_and(|owner| owner.thread == thread && owner.tab == tab && owner.page == page);
        if same {
            self.owner.take()
        } else {
            None
        }
    }

    /// Takes the owner for one exact tab, for a close or selection change.
    pub(crate) fn close_tab(&mut self, thread: &str, tab: &str) -> Option<Owner> {
        let same = self
            .owner
            .as_ref()
            .is_some_and(|owner| owner.thread == thread && owner.tab == tab);
        if same {
            self.owner.take()
        } else {
            None
        }
    }

    /// Takes the current owner before opening an inspector for another page.
    pub(crate) fn close(&mut self) -> Option<Owner> {
        self.owner.take()
    }

    /// Takes the owner when its page was not placed this frame. `placed` is
    /// the page's stamp, never `covered`: a popover or dialog over a page is
    /// not a departure.
    pub(crate) fn leaves(&mut self, placed: bool, page: usize) -> Option<Owner> {
        if placed {
            return None;
        }
        let left = self.owner.as_ref().is_some_and(|owner| owner.page == page);
        if left {
            self.owner.take()
        } else {
            None
        }
    }
}

/// The exact page operations the fixture replaces. `PanelPage` implements
/// these with CEF's pinned `BrowserHost` methods; the fixture's fake only
/// records calls, so it never opens a window or moves focus.
pub(crate) trait Page {
    fn show_dev_tools(&self) -> bool;
    fn close_dev_tools(&self);
    fn has_dev_tools(&self) -> bool;
}

/// Opens the inspector, or closes it when it is already open. Returns whether
/// CEF actually associated its DevTools host: `ShowDevTools` has no result, so
/// the page reads synchronous `HasDevTools` before claiming the open.
pub(crate) fn toggle<P: Page>(request: Request<'_>, page: &P) -> Result<bool, Refusal> {
    route(request)?;
    if page.has_dev_tools() {
        page.close_dev_tools();
        Ok(false)
    } else if page.show_dev_tools() {
        Ok(true)
    } else {
        Err(Refusal::RuntimeUnavailable)
    }
}

/// Closes this page's inspector if it is open. Used when the tab closes, the
/// selection moves away or another page's Browser frame claims the inspector.
pub(crate) fn close_if_open<P: Page>(page: &P) -> bool {
    if page.has_dev_tools() {
        page.close_dev_tools();
        true
    } else {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    #[derive(Default)]
    struct FakePage {
        browser_page: bool,
        show_ok: bool,
        open: Cell<bool>,
        shows: Cell<u32>,
        closes: Cell<u32>,
    }

    impl FakePage {
        fn browser() -> Self {
            Self {
                browser_page: true,
                show_ok: true,
                ..Self::default()
            }
        }
    }

    impl Page for FakePage {
        fn show_dev_tools(&self) -> bool {
            if !self.browser_page || !self.show_ok {
                return false;
            }
            self.shows.set(self.shows.get() + 1);
            self.open.set(true);
            true
        }

        fn close_dev_tools(&self) {
            self.closes.set(self.closes.get() + 1);
            self.open.set(false);
        }

        fn has_dev_tools(&self) -> bool {
            self.open.get()
        }
    }

    fn request<'a>(
        thread: &'a str,
        selected: Option<&'a str>,
        requested: &'a str,
        tab_thread: Option<&'a str>,
        page: &FakePage,
    ) -> Request<'a> {
        Request {
            thread,
            selected,
            requested,
            tab_thread,
            closed: false,
            page_ready: true,
            web: true,
            browser_page: page.browser_page,
        }
    }

    #[test]
    fn routes_to_the_already_selected_ordinary_page() {
        let page = FakePage::browser();
        let request = request("thread", Some("tab"), "tab", Some("thread"), &page);
        assert_eq!(route(request), Ok(()));
        assert_eq!(toggle(request, &page), Ok(true));
        assert_eq!(page.shows.get(), 1);
        assert_eq!(page.closes.get(), 0);
        assert!(page.open.get());
    }

    #[test]
    fn a_refused_open_is_not_claimed() {
        let mut page = FakePage::browser();
        page.show_ok = false;
        let request = request("thread", Some("tab"), "tab", Some("thread"), &page);
        assert_eq!(toggle(request, &page), Err(Refusal::RuntimeUnavailable));
        assert!(!page.open.get());
        assert_eq!(page.shows.get(), 0);
        assert_eq!(page.closes.get(), 0);
    }

    #[test]
    fn a_second_press_closes_the_same_page() {
        let page = FakePage::browser();
        let request = request("thread", Some("tab"), "tab", Some("thread"), &page);
        assert_eq!(toggle(request, &page), Ok(true));
        assert_eq!(toggle(request, &page), Ok(false));
        assert_eq!(page.shows.get(), 1);
        assert_eq!(page.closes.get(), 1);
        assert!(!page.has_dev_tools());
    }

    #[test]
    fn refuses_another_tab_and_a_closed_tab() {
        let page = FakePage::browser();
        assert_eq!(
            route(request("thread", Some("one"), "two", Some("thread"), &page)),
            Err(Refusal::NotSelected)
        );
        let mut closed = request("thread", Some("one"), "one", Some("thread"), &page);
        closed.closed = true;
        assert_eq!(route(closed), Err(Refusal::Closed));
        assert_eq!(Refusal::Closed.name(), "Closed");
        assert_eq!(Refusal::NotSelected.name(), "NotSelected");
    }

    #[test]
    fn refuses_a_missing_or_cross_thread_tab() {
        let page = FakePage::browser();
        assert_eq!(
            route(request("thread", Some("tab"), "tab", None, &page)),
            Err(Refusal::NoSuchTab)
        );
        assert_eq!(
            route(request("thread", Some("tab"), "tab", Some("other"), &page)),
            Err(Refusal::NoSuchTab)
        );
    }

    #[test]
    fn refuses_sealed_previews_convex_and_non_web_pages() {
        let sealed = FakePage::default();
        let mut request = request("thread", Some("tab"), "tab", Some("thread"), &sealed);
        assert_eq!(route(request), Err(Refusal::NotBrowserPage));
        request.browser_page = true;
        request.web = false;
        assert_eq!(route(request), Err(Refusal::NotWeb));
        request.web = true;
        request.page_ready = false;
        assert_eq!(route(request), Err(Refusal::NotReady));
    }

    #[test]
    fn refuses_a_loading_or_uncommitted_document() {
        let page = FakePage::browser();
        let mut request = request("thread", Some("tab"), "tab", Some("thread"), &page);
        request.page_ready = false;
        assert_eq!(route(request), Err(Refusal::NotReady));
        request.page_ready = true;
        request.web = false;
        assert_eq!(route(request), Err(Refusal::NotWeb));
        assert_eq!(Refusal::AgentChanging.name(), "AgentChanging");
    }

    #[test]
    fn opening_one_page_replaces_the_previous_owner() {
        let mut life = Lifecycle::default();
        assert!(life.open("thread", "one", 1).is_none());
        assert_eq!(
            life.open("thread", "two", 2).map(|owner| owner.tab),
            Some("one".to_owned())
        );
        assert_eq!(life.owner().map(|owner| owner.page), Some(2));
        assert_eq!(life.close().map(|owner| owner.page), Some(2));
        assert!(life.owner().is_none());
    }

    #[test]
    fn another_page_cannot_close_the_owner() {
        let mut life = Lifecycle::default();
        life.open("thread", "tab", 1);
        assert!(life.close_page("thread", "tab", 2).is_none());
        assert!(life.close_tab("thread", "other").is_none());
        assert!(life.leaves(false, 2).is_none());
        assert!(life.owner().is_some());
        assert!(life.close_page("thread", "tab", 1).is_some());
        assert!(life.owner().is_none());
    }

    #[test]
    fn a_covered_page_keeps_the_inspector_but_an_offscreen_one_leaves() {
        let mut life = Lifecycle::default();
        life.open("thread", "tab", 7);
        assert!(life.leaves(true, 7).is_none());
        assert!(life.owner().is_some());
        assert!(life.leaves(false, 7).is_some());
        assert!(life.owner().is_none());
    }

    #[test]
    fn closing_one_page_does_not_touch_another() {
        let first = FakePage::browser();
        let second = FakePage::browser();
        first.show_dev_tools();
        assert!(close_if_open(&first));
        assert!(!close_if_open(&second));
        assert!(!first.has_dev_tools());
        assert!(!second.has_dev_tools());
        assert_eq!(second.shows.get(), 0);
        assert_eq!(second.closes.get(), 0);
    }
}

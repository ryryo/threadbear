// The panels round the main one (the Swift app's ThreadPanels.swift, and the
// Threads panel's toggles in AppModel+Chrome.swift):
//
// - the Threads panel folded away with ⌘/ and back as it was;
// - a thread open in a panel of its own (Open in New Panel), which stays put
//   whatever the sidebar picks, with its title line and menus in its bar and
//   its transcript and box under them, as in the main panel. Picking it again
//   anywhere brings its panel to the front. One transcript is drawn in one
//   place, so a main panel left with it selected says so (`OpenElsewhereNote`).
//   Open in New Tab and ⌘T put the same panel in the main panel's group as a
//   tab, rather than beside it;
// - tabs opened beside the main panel for what it shows (an agent's
//   show_panel as a tab), which close when the main panel moves on unless
//   they've been dragged out of its group.
use crate::app::Threadbear;
use crate::pane_store::{HomeTabs, Place};
use crate::shell::{
    SidebarMode, HIGHLIGHTS, HOME_PANE, HOME_PANE_SLOT, MAIN, TASK_DETAIL, THREADS,
};
use crate::style::{self, px};
use crate::thread::ThreadPane;
use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::prelude::*;
use gpui_kit::*;
use std::collections::{HashMap, HashSet};
use threadbear_dock::{DockDrop, DockEdge, DockGroup, DockLayout};

// A thread's own panel's id, the Swift app's, so a saved layout carries over.
pub(crate) use threadbear_core::thread_panels::{panel as thread_panel, pinned_thread};

/// What the app keeps for these panels (`Threadbear::thread_panels`).
#[derive(Default)]
pub(crate) struct ThreadPanels {
    /// Each thread open in a panel of its own, by thread: its transcript and
    /// box, made the first time the panel draws, and let go when it closes.
    panes: HashMap<String, PanelPane>,
    /// Tabs opened beside the main panel for what it shows now (`mainTabs`).
    main_tabs: HashSet<String>,
    /// The owner of the home group's currently displayed tabs. Uses a
    /// separate key for pages that borrow a project's panels from a thread.
    owner: Option<PaneOwner>,
    page_places: HashMap<MainContext, Place>,
    /// Distinguishes closing the last tab from walking away with panels hidden.
    home_was_open: bool,
    /// Reviews whose panels went with a context switch or Hide Panels. They
    /// rest and keep their state for the thread's return rather than closing.
    pub(crate) reviews_away: HashSet<String>,
    /// PR panel views, by panel id, let go when the panel closes (pr_view.rs).
    pub(crate) pr_views: HashMap<String, Entity<crate::pr_view::PrPanelView>>,
    /// File panel views, by panel id, let go when the panel closes (files.rs).
    pub(crate) file_views: HashMap<String, Entity<crate::files::FilePanelView>>,
    /// Folder panel views, by panel id, let go when the panel closes (folders.rs).
    pub(crate) folder_views: HashMap<String, Entity<crate::folders::FolderPanelView>>,
    /// The project task open in `TASK_DETAIL` for each home owner.
    pub(crate) task_details: HashMap<PaneOwner, (String, String)>,
    /// What the main panel showed when last looked at.
    pub(crate) context: Option<MainContext>,
    /// Pinned list and picture panels' views, by panel id (pinned_panels.rs).
    pub(crate) pinned: HashMap<String, Entity<crate::pinned_panels::PinnedPanelView>>,
}

#[derive(Clone, PartialEq, Eq, Hash)]
pub(crate) enum PaneOwner {
    Thread(String),
    Page(MainContext),
}

fn home_local(panel: &str) -> bool {
    panel != HOME_PANE_SLOT
        && (Threadbear::is_pane_section(panel)
            || thread_preview(panel)
            || panel == TASK_DETAIL
            || crate::review_window::review_panel_thread(panel).is_some())
}

pub(crate) fn thread_preview(panel: &str) -> bool {
    threadbear_core::highlights::is_preview_panel(panel)
        || threadbear_core::pull_requests::panel_url(panel).is_some()
}

fn add_home(layout: &mut DockLayout, panel: &str) {
    layout.add(panel, DockDrop::window(DockEdge::Right));
    if let Some(mut group) = layout.group_containing(panel) {
        let id = std::mem::replace(&mut group.id, HOME_PANE.into());
        layout.replace_group(&id, group);
    }
}

fn home_tab_or_slot(panel: &str) -> bool {
    home_local(panel) || panel == HOME_PANE_SLOT
}

/// A group can still contain independently docked panels when home tabs are hidden.
pub(crate) fn showing_home_group(layout: &DockLayout) -> Option<DockGroup> {
    layout
        .group(HOME_PANE)
        .filter(|group| group.panels.iter().any(|p| home_tab_or_slot(p)))
}

fn start_showing_home(layout: &mut DockLayout) {
    if showing_home_group(layout).is_some() {
        return;
    }
    if layout.group(HOME_PANE).is_some() {
        // Make the restored local tab the front one after Show Panels.
        layout.add(HOME_PANE_SLOT, DockDrop::tab(HOME_PANE));
    } else {
        add_home(layout, HOME_PANE_SLOT);
    }
}

fn home_tabs(layout: &DockLayout) -> Option<HomeTabs> {
    let group = showing_home_group(layout)?;
    let panels: Vec<_> = group.panels.into_iter().filter(|p| home_local(p)).collect();
    let selected = if panels.contains(&group.selected) {
        group.selected
    } else {
        panels.first().cloned().unwrap_or_else(|| HIGHLIGHTS.into())
    };
    Some(HomeTabs {
        panels,
        selected,
        reveal_highlights: false,
    })
}

/// Replaces only the context's tabs. Existing tabs that live elsewhere
/// (including float windows) never get moved back by a restore.
fn apply_home_tabs(layout: &mut DockLayout, saved: &HomeTabs, available: impl Fn(&str) -> bool) {
    let Some(mut group) = showing_home_group(layout) else {
        return;
    };
    let elsewhere =
        |p: &str| layout.contains(p) && !group.panels.iter().any(|existing| existing == p);
    let mut local = Vec::new();
    for panel in &saved.panels {
        if home_local(panel) && !elsewhere(panel) && available(panel) && !local.contains(panel) {
            local.push(panel.clone());
        }
    }
    if !local.contains(&saved.selected)
        && !elsewhere(HIGHLIGHTS)
        && !local.iter().any(|p| p == HIGHLIGHTS)
    {
        // Highlights is also the structural default when the contents are
        // folded away on an empty Bot workspace or project page.
        local.insert(0, HIGHLIGHTS.into());
    }
    let global_selected = !home_tab_or_slot(&group.selected);
    let insert_at = group
        .panels
        .iter()
        .take_while(|p| !home_tab_or_slot(p))
        .count();
    group.panels.retain(|p| !home_tab_or_slot(p));
    group.panels.splice(insert_at..insert_at, local);
    if group.panels.is_empty() {
        group.panels.push(HOME_PANE_SLOT.into());
    }
    if !global_selected {
        group.selected = if group.panels.contains(&saved.selected) {
            saved.selected.clone()
        } else if group.panels.iter().any(|p| p == HIGHLIGHTS) {
            HIGHLIGHTS.to_owned()
        } else {
            group.panels[0].clone()
        };
    }
    layout.replace_group(HOME_PANE, group);
}

struct PanelPane {
    pane: Entity<ThreadPane>,
    /// A thread: link in its transcript.
    _events: Subscription,
}

/// What the main panel shows: a thread, a project's page or one of the
/// activity bar's pages. Its tabs go when this changes.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(crate) struct MainContext {
    pub(crate) thread: Option<String>,
    pub(crate) project: Option<String>,
    pub(crate) page: Option<SidebarMode>,
}

fn forget_place_panel(place: &mut Place, panel: &str) -> bool {
    let mut changed = false;
    if let Some(home) = &mut place.home {
        let before = home.panels.len();
        home.panels.retain(|id| id != panel);
        changed |= before != home.panels.len();
        if home.selected == panel {
            home.selected = home
                .panels
                .first()
                .cloned()
                .unwrap_or_else(|| HIGHLIGHTS.into());
            changed = true;
        }
    }
    if place.selected.as_deref() == Some(panel) {
        place.selected = None;
        changed = true;
    }
    changed
}

impl ThreadPanels {
    fn home_tabs_to_save(&mut self, layout: &DockLayout) -> Option<HomeTabs> {
        let tabs = home_tabs(layout);
        let was_open = std::mem::replace(&mut self.home_was_open, tabs.is_some());
        // Closing or moving the last tab clears the saved tabs. Hide Panels
        // clears the flag first so walking away preserves them.
        tabs.or_else(|| was_open.then(HomeTabs::default))
    }

    pub(crate) fn hide_home_tabs(&mut self, layout: &mut DockLayout) {
        self.home_was_open = false;
        if let Some(group) = showing_home_group(layout) {
            for panel in group.panels.iter().filter(|p| home_tab_or_slot(p)) {
                if let Some(thread) = crate::review_window::review_panel_thread(panel) {
                    self.reviews_away.insert(thread.to_owned());
                }
                layout.close(panel);
            }
        }
    }

    /// Marks reviews whose home tabs `after` no longer has. They went with
    /// the context being replaced, so they are kept rather than closed.
    fn note_reviews_away(&mut self, before: &DockLayout, after: &DockLayout) {
        let Some(group) = showing_home_group(before) else {
            return;
        };
        for panel in group
            .panels
            .iter()
            .filter(|p| crate::review_window::review_panel_thread(p).is_some())
        {
            if !after.contains(panel) {
                if let Some(thread) = crate::review_window::review_panel_thread(panel) {
                    self.reviews_away.insert(thread.to_owned());
                }
            }
        }
    }

    /// The panes of the threads open in panels of their own.
    pub(crate) fn panes(&self) -> impl Iterator<Item = &Entity<ThreadPane>> {
        self.panes.values().map(|p| &p.pane)
    }
}

impl Threadbear {
    // ---------------------------------------------------------------- the Threads panel

    /// ⌘/ folded the Threads panel away (`threadsCollapsed`). It stays in the
    /// layout with nothing to show (`panel_available`), so the dock gives its
    /// room to the rest and it comes back where it was, as wide as it was.
    pub(crate) fn threads_collapsed(&self) -> bool {
        self.settings.saved.threads_collapsed == Some(true)
    }

    /// The Threads panel is on screen: in the layout and not folded away
    /// (`threadsShowing`), which is what the View menu's titles go by.
    pub(crate) fn threads_showing(&self, cx: &App) -> bool {
        self.dock.read(cx).layout().contains(THREADS) && !self.threads_collapsed()
    }

    pub(crate) fn set_threads_collapsed(&mut self, collapsed: bool, cx: &mut Context<Self>) {
        if self.threads_collapsed() == collapsed {
            return;
        }
        self.settings.saved.threads_collapsed = collapsed.then_some(true);
        self.save_settings_soon(cx);
        // The dock asks what's available as it draws, so a redraw is all it
        // takes; the menus' titles follow (`menus_stale`).
        self.dock.update(cx, |_, cx| cx.notify());
        cx.notify();
    }

    /// ⌘/ (`toggleThreadsCollapsed`): folds the Threads panel away, or
    /// brings it back as it was. The activity bar stays. If Hide Threads had
    /// taken the panel out of the layout, this puts it back instead.
    pub(crate) fn toggle_threads_collapsed(&mut self, cx: &mut Context<Self>) {
        if !self.dock.read(cx).layout().contains(THREADS) {
            self.set_threads_collapsed(false, cx);
            self.dock.update(cx, |m, cx| {
                m.open(THREADS, DockDrop::window(DockEdge::Left), cx)
            });
            return;
        }
        let collapsed = !self.threads_collapsed();
        self.set_threads_collapsed(collapsed, cx);
    }

    /// A view's icon in the activity bar, or Show Inbox and the rest in the
    /// Thread menu, bring the Threads panel back if ⌘/ folded it away, as
    /// the Swift app's do.
    pub(crate) fn unfold_threads(&mut self, cx: &mut Context<Self>) {
        self.set_threads_collapsed(false, cx);
    }

    // ---------------------------------------------------------------- a thread in a panel of its own

    /// The pane of a thread open in a panel of its own, once it's drawn.
    pub(crate) fn thread_panel_pane(&self, id: &str) -> Option<Entity<ThreadPane>> {
        self.thread_panels.panes.get(id).map(|p| p.pane.clone())
    }

    /// Whether a thread is open in a panel of its own.
    pub(crate) fn has_thread_panel(&self, id: &str, cx: &App) -> bool {
        self.dock.read(cx).layout().contains(&thread_panel(id))
    }

    /// Open in New Panel (`openThreadInPanel`): a panel of its own to the
    /// right of the main panel, where it stays whatever the sidebar picks.
    /// The thread moves out of the main panel if it's there, taking its
    /// transcript with it, and the main panel goes to a new thread. One
    /// that's in a panel already comes to the front.
    pub(crate) fn open_thread_in_panel(&mut self, id: String, cx: &mut Context<Self>) {
        self.open_thread_panel(id, false, cx);
    }

    /// Open in New Tab: the same panel of its own, as a tab in the main
    /// panel's group rather than a split beside it, in front of the main
    /// panel's own tab.
    pub(crate) fn open_thread_in_tab(&mut self, id: String, cx: &mut Context<Self>) {
        self.open_thread_panel(id, true, cx);
    }

    fn open_thread_panel(&mut self, id: String, as_tab: bool, cx: &mut Context<Self>) {
        let panel = thread_panel(&id);
        if self.has_thread_panel(&id, cx) {
            self.dock.update(cx, |m, cx| {
                m.show(&panel, &[], DockDrop::window(DockEdge::Right), cx)
            });
            return;
        }
        if !self.threads.contains_key(&id) {
            return;
        }
        if self.selected.as_deref() == Some(id.as_str()) {
            self.close_subagent(cx);
            // Its transcript goes with it, still reading the thread, rather
            // than the thread being read again from the start.
            if self
                .pane
                .as_ref()
                .is_some_and(|p| p.read(cx).summary.id == id)
            {
                if let Some(pane) = self.pane.take() {
                    self.pane_events = None;
                    self.keep_panel_pane(id, pane, cx);
                }
            }
            self.new_thread(cx);
            // The main panel moving on brings its own tab to the front
            // (`main_context_maybe_changed`): done now rather than once the
            // app has changed, so the thread's tab opens in front of it.
            if as_tab {
                self.main_context_maybe_changed(cx);
            }
        }
        let drop = match self.dock.read(cx).layout().group_containing(MAIN) {
            Some(main) if as_tab => DockDrop::tab(main.id),
            Some(main) => DockDrop::edge(main.id, DockEdge::Right),
            None => DockDrop::window(DockEdge::Right),
        };
        self.dock.update(cx, |m, cx| m.open(&panel, drop, cx));
        cx.notify();
    }

    /// New Tab (⌘T), as a browser's: the thread in the main panel moves to a
    /// tab of its own, its transcript going with it, and the main panel comes
    /// to the front on a new thread with the cursor in its box. With no
    /// thread showing there (the new-thread page, a project's page, a list's
    /// home page), or one that's in a panel of its own already, it's New
    /// Thread with the main panel brought to the front.
    pub(crate) fn new_tab(&mut self, cx: &mut Context<Self>) {
        let showing = self
            .selected
            .clone()
            .filter(|_| self.projects.open.is_none() && self.home_page().is_none())
            .filter(|id| !self.has_thread_panel(id, cx));
        if let Some(id) = showing {
            self.open_thread_in_tab(id, cx);
        }
        // Wherever that left the main panel (a thread that's gone from the
        // list isn't moved): a new thread, the cursor in its box.
        self.new_thread(cx);
        self.dock.update(cx, |m, cx| {
            if m.layout().contains(MAIN) {
                m.select(MAIN, cx);
            }
        });
    }

    /// Move to Main Panel, and the note's Show it here: the panel closes and
    /// the thread shows in the main panel, its transcript carried over.
    pub(crate) fn move_to_main_panel(
        &mut self,
        id: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let moved = self.thread_panels.panes.remove(&id).map(|p| p.pane);
        self.dock
            .update(cx, |m, cx| m.close(&thread_panel(&id), cx));
        // Selected behind the note (Back went to it): not open there yet.
        if self.selected.as_deref() == Some(id.as_str()) && self.pane.is_none() {
            self.selected = None;
        }
        self.open_with(id, moved, window, cx);
    }

    /// A thread named from anywhere (its row, a link, Back): shown in its
    /// own panel if it has one, which comes to the front while the main
    /// panel stays as it is, as the Swift app's `select` does (Back
    /// included, which `show(place)` sends through `select`). Says whether
    /// it did.
    pub(crate) fn open_in_its_panel(&mut self, id: &str, cx: &mut Context<Self>) -> bool {
        if !self.has_thread_panel(id, cx) {
            return false;
        }
        let panel = thread_panel(id);
        self.dock.update(cx, |m, cx| {
            m.show(&panel, &[], DockDrop::window(DockEdge::Right), cx)
        });
        // Seen now, if its tab was behind another.
        self.mark_thread_panels_seen(cx);
        true
    }

    /// The thread the main panel has selected but can't show, as it's open
    /// in a panel of its own. Opening a thread sends it to its own panel, so
    /// no click leaves the window like this, in either app: it's the Swift
    /// app's safety net (DetailView's `OpenElsewhereNote` branch), kept so a
    /// transcript is never drawn in two places.
    pub(crate) fn open_elsewhere(&self, cx: &App) -> Option<String> {
        let id = self.selected.clone()?;
        (self.pane.is_none()
            && self.home_page().is_none()
            && self.projects.open.is_none()
            && self.has_thread_panel(&id, cx))
        .then_some(id)
    }

    /// Takes a pane on as a thread's panel's, opening a thread: link in it
    /// in the main panel.
    fn keep_panel_pane(&mut self, id: String, pane: Entity<ThreadPane>, cx: &mut Context<Self>) {
        let events = cx.subscribe(
            &pane,
            |this, _, event: &crate::rows::OpenThreadRequest, cx| {
                this.open_linked_from_panel(event.0.clone(), cx)
            },
        );
        self.thread_panels.panes.insert(
            id,
            PanelPane {
                pane,
                _events: events,
            },
        );
    }

    /// A thread that goes on as another (cloud_card.rs): its panel stays
    /// where it is, on the new one.
    pub(crate) fn swap_panel_pane(
        &mut self,
        from: &str,
        to: &str,
        pane: Entity<ThreadPane>,
        cx: &mut Context<Self>,
    ) {
        self.keep_panel_pane(to.to_owned(), pane, cx);
        self.dock.update(cx, |m, cx| {
            m.rename(&thread_panel(from), &thread_panel(to), cx)
        });
        self.thread_panels.panes.remove(from);
    }

    /// A thread: link clicked in a panel's transcript (its id or a unique
    /// start of one). The panel can be in a window of its own, so the main
    /// window does the opening, once this update's over.
    fn open_linked_from_panel(&mut self, start: String, cx: &mut Context<Self>) {
        let matches: Vec<String> = self
            .threads
            .keys()
            .filter(|k| **k == start || k.starts_with(&start))
            .cloned()
            .collect();
        let [only] = matches.as_slice() else { return };
        let (id, me, window) = (only.clone(), cx.entity().downgrade(), self.main_window);
        cx.defer(move |cx| {
            window
                .update(cx, |_, window, cx| {
                    me.update(cx, |this, cx| this.open(id, window, cx)).ok();
                })
                .ok();
        });
    }

    /// The panel's title: the thread's, as in the main panel.
    pub(crate) fn thread_panel_title(&self, panel: &str) -> Option<String> {
        let id = pinned_thread(panel)?;
        let title = self
            .threads
            .get(id)
            .map(|t| t.title.clone())
            .unwrap_or_default();
        Some(if title.is_empty() {
            "Untitled".into()
        } else {
            title
        })
    }

    /// The panel's bar: the thread's title line (`HeaderTitle`).
    pub(crate) fn thread_panel_header(
        &mut self,
        panel: &str,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let thread = self
            .threads
            .get(pinned_thread(panel)?)
            .map(|t| (**t).clone())?;
        Some(self.render_thread_title(thread, cx))
    }

    /// The end of its bar: Share and the ... menu, but no back and forward,
    /// which are the main panel's (`ShareButton(pinned:)`, `ThreadMenuButton(pinned:)`).
    pub(crate) fn thread_panel_buttons(
        &mut self,
        panel: &str,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let thread = self
            .threads
            .get(pinned_thread(panel)?)
            .map(|t| (**t).clone())?;
        let share = self
            .website_url
            .is_some()
            .then(|| self.render_share_button(&thread, cx));
        let more = self.render_more_button(&thread, cx);
        Some(
            h_flex()
                .flex_none()
                .items_center()
                .children(share)
                .child(more)
                .into_any_element(),
        )
    }

    /// The pane of the thread in a panel of its own whose box (or a card's
    /// Something else box) has the focus: what a menu command or its key
    /// acts on in place of the main panel's thread.
    pub(crate) fn focused_panel_pane(
        &self,
        window: &Window,
        cx: &App,
    ) -> Option<Entity<ThreadPane>> {
        self.thread_panels
            .panes()
            .find(|pane| {
                pane.read(cx)
                    .composer
                    .read(cx)
                    .native_paste_target(window, cx)
                    .is_some()
            })
            .cloned()
    }

    /// The thread a menu command (Archive, Stop, Hibernate, Copy
    /// Transcript) acts on: one in a panel of its own while its box has the
    /// focus, else the main panel's.
    pub(crate) fn command_thread(&self, window: &Window, cx: &App) -> Option<String> {
        match self.focused_panel_pane(window, cx) {
            Some(pane) => Some(pane.read(cx).summary.id.clone()),
            None => self.selected.clone(),
        }
    }

    /// What a thread's own panel shows (`PinnedThreadView`): its sign-in
    /// line and its reviews waiting over its transcript and box, as in the
    /// main panel.
    pub(crate) fn thread_panel_view(
        &mut self,
        panel: &str,
        ghost: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        // A drag's ghost is the empty panel: a transcript is drawn in one place.
        let Some(thread) = pinned_thread(panel)
            .and_then(|id| self.threads.get(id))
            .cloned()
            .filter(|_| !ghost)
        else {
            return div().size_full().into_any_element();
        };
        let pane = match self.thread_panel_pane(&thread.id) {
            Some(pane) => pane,
            None => {
                // Another runner's thread: its logins fill the pickers once they've come.
                if let Some(runner) = thread.runner_id.clone() {
                    self.load_remote_logins(runner, cx);
                }
                let composer = self.composer_for(&thread.id, window, cx);
                let (client, summary) = (self.client.clone(), (*thread).clone());
                // One kept loaded since it was last open shows at once.
                let pane = match self.kept.take(&thread.id, cx) {
                    Some(pane) => {
                        pane.update(cx, |p, cx| {
                            p.summary_changed(&summary, cx);
                            p.shown_again(cx);
                        });
                        pane
                    }
                    None => cx.new(|cx| ThreadPane::new(client, summary, composer.clone(), cx)),
                };
                composer.update(cx, |c, cx| {
                    c.attach(pane.downgrade());
                    cx.notify();
                });
                self.keep_panel_pane(thread.id.clone(), pane.clone(), cx);
                pane
            }
        };
        let mut column = v_flex().size_full();
        let (account, remote) = (
            self.sign_in_account(&thread, cx),
            self.remote_sign_in_runner(&thread, cx),
        );
        if self.sign_in_needed(&thread, cx) {
            column = column.child(self.render_signin_banner(&thread, account, remote, cx));
        } else if let Some(retry) = self.bot_kickoff_retry_button(&thread, cx) {
            column = column.child(div().px(px(14.)).py(px(7.)).child(retry));
        }
        if let Some(bar) = self.pending_reviews_bar(&thread, cx) {
            column = column.child(bar);
        }
        column
            .child(div().flex_1().min_h_0().child(pane))
            .into_any_element()
    }

    /// In the main panel, for a thread that's open in a panel of its own
    /// (reached by Back, say): it can only show in one place at a time
    /// (`OpenElsewhereNote`).
    pub(crate) fn render_open_elsewhere(
        &mut self,
        id: String,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let me = cx.entity().downgrade();
        let (go_id, here_id, here_me) = (id.clone(), id, me.clone());
        let go = crate::push_button::PushButton::new(
            "elsewhere-go",
            "Go to it",
            "Bring its panel to the front",
        )
        .render(cx, move |_, _, cx| {
            let panel = thread_panel(&go_id);
            me.update(cx, |this, cx| {
                this.dock.update(cx, |m, cx| {
                    m.show(&panel, &[], DockDrop::window(DockEdge::Right), cx)
                });
                this.mark_thread_panels_seen(cx);
            })
            .ok();
        });
        let here = crate::push_button::PushButton::new(
            "elsewhere-here",
            "Show it here",
            "Close its panel and show the thread in the main panel",
        )
        .render(cx, move |_, window, cx| {
            here_me
                .update(cx, |this, cx| {
                    this.move_to_main_panel(here_id.clone(), window, cx)
                })
                .ok();
        });
        v_flex()
            .size_full()
            .items_center()
            .justify_center()
            .gap(px(10.))
            .child(
                div()
                    .text_size(px(style::size::LABEL))
                    .line_height(px(style::natural_line(style::size::LABEL)))
                    .text_color(style::secondary_text(cx))
                    .child(threadbear_core::tr!(
                        "This thread is open in its own panel."
                    )),
            )
            .child(h_flex().gap(px(8.)).child(go).child(here))
            .into_any_element()
    }

    /// A thread was deleted: its panel goes too (`forget`).
    pub(crate) fn close_thread_panel(&mut self, id: &str, cx: &mut Context<Self>) {
        let panel = thread_panel(id);
        if self.dock.read(cx).layout().contains(&panel) {
            self.dock.update(cx, |m, cx| m.close(&panel, cx));
        }
    }

    /// Reads the threads in panels of their own that are in front (their
    /// tab's showing, or they have a window of their own), as the main
    /// panel's thread is read: only while one of the app's windows is.
    pub(crate) fn mark_thread_panels_seen(&mut self, cx: &mut Context<Self>) {
        let showing: Vec<Entity<ThreadPane>> = self
            .thread_panels
            .panes
            .iter()
            .filter(|(id, _)| self.dock.read(cx).is_showing(&thread_panel(id)))
            .map(|(_, p)| p.pane.clone())
            .collect();
        for pane in showing {
            pane.update(cx, |p, _| {
                p.behind = false;
                p.mark_seen();
            });
        }
    }

    /// After every layout change (`dockChanged`): a tab dragged out of the
    /// main panel's group is Mike's to keep, panels that closed let go of
    /// their threads, and each thread's panel knows whether it's in front.
    /// A thread whose panel closed while the main panel had it selected
    /// behind the note shows there again, still reading.
    pub(crate) fn thread_panels_layout_changed(
        &mut self,
        layout: &DockLayout,
        cx: &mut Context<Self>,
    ) {
        let main = layout.group_containing(MAIN);
        self.thread_panels
            .main_tabs
            .retain(|p| main.as_ref().is_some_and(|g| g.panels.contains(p)));
        let gone: Vec<String> = self
            .thread_panels
            .panes
            .keys()
            .filter(|id| !layout.contains(&thread_panel(id)))
            .cloned()
            .collect();
        let main_thread = self.pane.as_ref().map(|p| p.read(cx).summary.id.clone());
        for id in gone {
            let Some(left) = self.thread_panels.panes.remove(&id) else {
                continue;
            };
            if self.selected.as_deref() == Some(id.as_str()) && self.pane.is_none() {
                let (me, window) = (cx.entity().downgrade(), self.main_window);
                cx.defer(move |cx| {
                    window
                        .update(cx, |_, window, cx| {
                            me.update(cx, |this, cx| {
                                this.selected = None;
                                this.open_with(id, Some(left.pane), window, cx);
                            })
                            .ok();
                        })
                        .ok();
                });
                continue;
            }
            // The main panel may be reading it now (Move to Main Panel).
            // Otherwise it's kept loaded, for opening again (pane_cache.rs).
            if main_thread.as_deref() != Some(id.as_str()) {
                self.kept.keep(left.pane, cx);
            }
        }
        for (id, panel) in &self.thread_panels.panes {
            let behind = !self.dock.read(cx).is_showing(&thread_panel(id));
            panel.pane.update(cx, |p, _| p.behind = behind);
        }
        self.mark_thread_panels_seen(cx);
    }

    // ---------------------------------------------------------------- tabs for what the main panel shows

    /// Opens a panel as a tab beside the main panel, for what it shows now
    /// (`openMainTab`). It closes when the main panel moves on, unless it's
    /// dragged out of the main panel's group first.
    pub(crate) fn open_main_tab(&mut self, panel: &str, cx: &mut Context<Self>) {
        let Some(main) = self.dock.read(cx).layout().group_containing(MAIN) else {
            self.dock.update(cx, |m, cx| {
                m.open(panel, DockDrop::window(DockEdge::Right), cx)
            });
            return;
        };
        self.thread_panels.main_tabs.insert(panel.to_owned());
        self.dock
            .update(cx, |m, cx| m.open(panel, DockDrop::tab(main.id), cx));
    }

    pub(crate) fn current_main_context(&self) -> MainContext {
        MainContext {
            thread: self.selected.clone(),
            project: self.projects.open.clone(),
            page: self.home_page(),
        }
    }

    /// Opens a preview or a section in the right-hand home group. A
    /// panel already moved elsewhere keeps its placement.
    pub(crate) fn open_home_tab(&mut self, panel: &str, cx: &mut Context<Self>) {
        self.main_context_maybe_changed(cx);
        let layout = self.dock.read(cx).layout();
        if layout.contains(panel) || layout.group(HOME_PANE).is_some() {
            self.dock.update(cx, |m, cx| {
                m.update_controller(cx, |c| {
                    c.show(panel, &[], &DockDrop::tab(HOME_PANE));
                    if c.layout.group(HOME_PANE).is_some_and(|g| {
                        g.panels.iter().any(|p| p == panel)
                            && g.panels.iter().any(|p| p == HOME_PANE_SLOT)
                    }) {
                        c.close(HOME_PANE_SLOT);
                    }
                })
            });
            return;
        }
        self.dock.update(cx, |m, cx| {
            m.update_controller(cx, |c| add_home(&mut c.layout, panel))
        });
    }

    pub(crate) fn pane_owner(&self, context: &MainContext) -> PaneOwner {
        if let Some(project) = &context.project {
            return PaneOwner::Page(MainContext {
                thread: None,
                project: Some(project.clone()),
                page: None,
            });
        }
        if context.page.is_none() {
            if let Some(thread) = &context.thread {
                return PaneOwner::Thread(thread.clone());
            }
        }
        PaneOwner::Page(context.clone())
    }

    /// Saves the current home tabs, using the owner that was on screen when
    /// they were displayed (the sidebar selection may already have moved).
    pub(crate) fn remember_home_tabs(&mut self, layout: &DockLayout, cx: &mut Context<Self>) {
        let Some(mut tabs) = self.thread_panels.home_tabs_to_save(layout) else {
            return;
        };
        tabs.reveal_highlights = self.bots.highlights_requested && layout.contains(HIGHLIGHTS);
        let Some(owner) = &self.thread_panels.owner else {
            return;
        };
        let panels = self.side.read(cx).remembered_home_previews(&tabs);
        match owner {
            PaneOwner::Thread(id) => self.side.update(cx, |side, _| {
                side.remember_home(id, tabs, panels);
            }),
            PaneOwner::Page(context) => {
                let place = self
                    .thread_panels
                    .page_places
                    .entry(context.clone())
                    .or_default();
                place.home = Some(tabs);
                place.panels = panels;
            }
        }
    }

    pub(crate) fn prune_preview_panels(&mut self, layout: &DockLayout, cx: &mut Context<Self>) {
        self.thread_panels
            .pr_views
            .retain(|panel, _| layout.contains(panel));
        self.thread_panels
            .file_views
            .retain(|panel, _| layout.contains(panel));
        self.thread_panels
            .folder_views
            .retain(|panel, _| layout.contains(panel));
        self.side.update(cx, |side, cx| {
            let files: Vec<_> = side
                .file_panels
                .keys()
                .filter(|p| !layout.contains(p))
                .cloned()
                .collect();
            let folders: Vec<_> = side
                .folder_panels
                .keys()
                .filter(|p| !layout.contains(p))
                .cloned()
                .collect();
            for panel in files {
                side.drop_file_panel(&panel, cx);
            }
            for panel in folders {
                side.drop_folder_panel(&panel);
            }
        });
    }

    fn current_place(&self, cx: &App) -> Place {
        match &self.thread_panels.owner {
            Some(PaneOwner::Thread(id)) => self.side.read(cx).places.get(id),
            Some(PaneOwner::Page(context)) => self.thread_panels.page_places.get(context),
            None => None,
        }
        .cloned()
        .unwrap_or_default()
    }

    /// Forgets a panel saved for a thread or page while it was away. Reviews
    /// close themselves after their answer lands even if Mike moved to another
    /// thread before the send came back; without this the saved home tabs put
    /// the finished review back on his return.
    pub(crate) fn forget_saved_panel(&mut self, panel: &str, cx: &mut Context<Self>) {
        for place in self.thread_panels.page_places.values_mut() {
            forget_place_panel(place, panel);
        }
        if let Some(thread) = crate::review_window::review_panel_thread(panel).map(str::to_owned) {
            self.thread_panels.reviews_away.remove(&thread);
            self.side.update(cx, |side, _| {
                if let Some(place) = side.places.get_mut(&thread) {
                    if forget_place_panel(place, panel) {
                        place.at = crate::pane_store::now();
                        crate::pane_store::save(&side.places);
                    }
                }
            });
        }
        cx.notify();
    }

    /// Show Panels uses the current context's tabs even if Hide Panels was
    /// pressed while a different thread was on screen.
    pub(crate) fn show_home_tabs(&mut self, cx: &mut Context<Self>) {
        let place = self.current_place(cx);
        let mut layout = self.dock.read(cx).layout().clone();
        start_showing_home(&mut layout);
        let reviews = self.restore_home_tabs(&mut layout, &place, cx);
        self.dock.update(cx, |m, cx| m.set_layout(layout, cx));
        self.reopen_review_panels(&reviews, cx);
    }

    fn restore_home_tabs(
        &mut self,
        layout: &mut DockLayout,
        place: &Place,
        cx: &mut Context<Self>,
    ) -> Vec<String> {
        let before = layout.clone();
        apply_home_tabs(layout, &place.home_tabs(), |id| {
            (id == HIGHLIGHTS || self.panel_available(id, cx))
                && crate::review_window::review_panel_thread(id)
                    .is_none_or(|thread| crate::review_window::review_pane_is_pending(thread, cx))
        });
        self.thread_panels.note_reviews_away(&before, layout);
        let reviews: Vec<String> = layout
            .group(HOME_PANE)
            .map(|group| {
                group
                    .panels
                    .iter()
                    .filter(|panel| crate::review_window::review_panel_thread(panel).is_some())
                    .cloned()
                    .collect()
            })
            .unwrap_or_default();
        if let (Some(group), Some(thread)) = (layout.group(HOME_PANE), self.pane_thread()) {
            self.side.update(cx, |side, cx| {
                for open in place.previews() {
                    let panel = open.panel_id();
                    if group.panels.contains(&panel) {
                        side.restore_home_preview(&panel, open, &thread, cx);
                    }
                }
            });
        }
        reviews
    }

    /// A context switch changes only the home group's contents. Its split
    /// and the rest of the dock stay in place, and a closed home stays closed.
    pub(crate) fn main_context_maybe_changed(&mut self, cx: &mut Context<Self>) {
        // The Live pages page's viewer lets go of its file once the main
        // panel shows something else (live_pages_list.rs).
        self.live_pages_page_left(cx);
        let now = self.current_main_context();
        let owner = self.pane_owner(&now);
        if self.thread_panels.context.as_ref() == Some(&now)
            && self.thread_panels.owner.as_ref() == Some(&owner)
        {
            return;
        }
        let mut layout = self.dock.read(cx).layout().clone();
        self.remember_home_tabs(&layout, cx);
        self.thread_panels.context = Some(now);
        let owner_changed = self.thread_panels.owner.as_ref() != Some(&owner);
        let detail_independent = layout.contains(TASK_DETAIL)
            && showing_home_group(&layout)
                .is_none_or(|group| !group.panels.iter().any(|panel| panel == TASK_DETAIL));
        if owner_changed && !detail_independent {
            if let (Some(previous), Some(active)) = (
                self.thread_panels.owner.clone(),
                self.tasks.active_drawer.clone(),
            ) {
                self.thread_panels
                    .task_details
                    .entry(previous)
                    .or_insert(active);
            }
            self.tasks.active_drawer = self.thread_panels.task_details.get(&owner).cloned();
        }
        self.thread_panels.owner = Some(owner);
        if let Some(main) = layout.group_containing(MAIN) {
            for panel in self
                .thread_panels
                .main_tabs
                .drain()
                .filter(|p| main.panels.contains(p))
            {
                layout.close(&panel);
            }
            layout.select(MAIN);
        }
        let mut restored_reviews = Vec::new();
        if owner_changed {
            let place = self.current_place(cx);
            self.bots.highlights_requested = place
                .home
                .as_ref()
                .is_some_and(|tabs| tabs.reveal_highlights);
            if let Some(group) = showing_home_group(&layout) {
                // Drop the old previews before opening new ones. Two threads can
                // use the same path on different machines.
                let mut without_previews = layout.clone();
                for panel in group.panels.iter().filter(|p| thread_preview(p)) {
                    without_previews.close(panel);
                }
                self.prune_preview_panels(&without_previews, cx);
                restored_reviews = self.restore_home_tabs(&mut layout, &place, cx);
            }
        }
        if &layout != self.dock.read(cx).layout() {
            self.dock.update(cx, |m, cx| m.display_context(layout, cx));
        }
        self.reopen_review_panels(&restored_reviews, cx);
    }

    /// The panels for the dump: each thread in a panel of its own, whether
    /// it's in front, and its transcript as the main one's is dumped.
    #[cfg(feature = "automation")]
    pub(crate) fn thread_panels_dump(&self, cx: &App) -> serde_json::Value {
        let layout = self.dock.read(cx).layout();
        let list: Vec<serde_json::Value> = layout
            .panels()
            .iter()
            .filter_map(|panel| {
                let id = pinned_thread(panel)?;
                let pane = self.thread_panels.panes.get(id);
                let thread = self.threads.get(id);
                Some(serde_json::json!({
                    "id": id,
                    // Its settings as its box's chips show them.
                    "mode": thread.map(|t| if t.permission_mode.is_empty() { "full" } else { t.permission_mode.as_str() }),
                    "archived": thread.is_some_and(|t| t.is_archived()),
                    "title": self.thread_panel_title(panel),
                    "showing": self.dock.read(cx).is_showing(panel),
                    "transcript": pane.map(|p| p.pane.read(cx).dump(cx)),
                }))
            })
            .collect();
        serde_json::json!(list)
    }
}

/// The automation's `open-panel`: a thread in a panel of its own, as the
/// row's Open in New Panel (Open in New Tab with `tab`), and `move-to-main`,
/// as Move to Main Panel.
#[cfg(feature = "automation")]
pub(crate) fn automation(
    app: &Entity<Threadbear>,
    cmd: &serde_json::Value,
    window: &mut Window,
    cx: &mut App,
) -> Result<serde_json::Value, String> {
    use gpui_kit::test::TestWindowExt as _;
    let start = cmd["id"]
        .as_str()
        .ok_or("id is the thread's id, or its start")?;
    let id = app.read(cx).thread_id_from(start)?;
    // `closePanel`: the same dock close a tab's × or middle-click performs,
    // for lifecycle specs that aren't about hit-testing the tab strip.
    if let Some(panel) = cmd["closePanel"].as_str() {
        let panel = if panel.starts_with("threadbear.") {
            panel.to_owned()
        } else {
            format!("threadbear.{panel}")
        };
        if !app.read(cx).dock.read(cx).layout().contains(&panel) {
            return Err(format!("{panel} isn't in the layout"));
        }
        app.update(cx, |t, cx| {
            t.dock.update(cx, |m, cx| m.close(&panel, cx));
        });
        window.render_frame(cx);
        return Ok(serde_json::json!(format!("ok closed {panel}")));
    }
    match cmd["cmd"].as_str() {
        Some("move-to-main") => {
            app.update(cx, |t, cx| t.move_to_main_panel(id.clone(), window, cx))
        }
        // `keepSelected`: the state the main panel's note is there for, which
        // no click reaches: the thread selected in the main panel as its own
        // panel opens (the Swift command does the same).
        _ if cmd["keepSelected"].as_bool() == Some(true) => app.update(cx, |t, cx| {
            if t.has_thread_panel(&id, cx) {
                return Err(format!("{id} is in a panel of its own already"));
            }
            t.open(id.clone(), window, cx);
            match t.pane.take() {
                Some(pane) if pane.read(cx).summary.id == id => {
                    t.pane_events = None;
                    t.keep_panel_pane(id.clone(), pane, cx);
                }
                other => t.pane = other,
            }
            let drop = match t.dock.read(cx).layout().group_containing(MAIN) {
                Some(main) => DockDrop::edge(main.id, DockEdge::Right),
                None => DockDrop::window(DockEdge::Right),
            };
            t.dock
                .update(cx, |m, cx| m.open(&thread_panel(&id), drop, cx));
            cx.notify();
            Ok(())
        })?,
        _ if cmd["tab"].as_bool() == Some(true) => {
            app.update(cx, |t, cx| t.open_thread_in_tab(id.clone(), cx))
        }
        _ => app.update(cx, |t, cx| t.open_thread_in_panel(id.clone(), cx)),
    }
    // Drawn, so its transcript starts reading as a person would see it.
    window.render_frame(cx);
    Ok(serde_json::json!(format!("ok {id}")))
}

#[cfg(test)]
mod home_tests {
    use super::{apply_home_tabs, forget_place_panel, home_tabs, start_showing_home, ThreadPanels};
    use crate::pane_store::{HomeTabs, Place};
    use crate::shell::{BROWSER, FILES, HIGHLIGHTS, HOME_PANE, TASK_DETAIL, TERMINAL};
    use threadbear_dock::{DockDrop, DockEdge};

    #[test]
    fn forgetting_a_saved_panel_takes_its_tab_and_selection() {
        let review = "threadbear.review:thread-a".to_owned();
        let mut place = Place {
            home: Some(HomeTabs {
                panels: vec![HIGHLIGHTS.into(), review.clone()],
                selected: review.clone(),
                ..Default::default()
            }),
            selected: Some(review.clone()),
            ..Default::default()
        };
        assert!(forget_place_panel(&mut place, &review));
        let home = place.home.unwrap();
        assert_eq!(home.panels, vec![HIGHLIGHTS]);
        assert_eq!(home.selected, HIGHLIGHTS);
        assert_eq!(place.selected, None);
    }

    #[test]
    fn forgetting_a_saved_panel_leaves_another_selection() {
        let review = "threadbear.review:thread-a".to_owned();
        let mut place = Place {
            home: Some(HomeTabs {
                panels: vec![HIGHLIGHTS.into(), FILES.into(), review.clone()],
                selected: FILES.into(),
                ..Default::default()
            }),
            ..Default::default()
        };
        assert!(forget_place_panel(&mut place, &review));
        let home = place.home.unwrap();
        assert_eq!(home.panels, vec![HIGHLIGHTS, FILES]);
        assert_eq!(home.selected, FILES);
    }

    #[test]
    fn switching_replaces_only_home_tabs_and_keeps_the_split() {
        let mut layout = crate::shell::default_layout();
        layout.add("patch.dashboard", DockDrop::tab(HOME_PANE));
        layout.add(FILES, DockDrop::window(DockEdge::Bottom));
        layout.set_fractions("window", &[0.2, 0.4, 0.4]);
        let a = home_tabs(&layout).unwrap();
        let b = HomeTabs {
            panels: vec![HIGHLIGHTS.into(), BROWSER.into()],
            selected: BROWSER.into(),
            ..Default::default()
        };
        let original = layout.clone();
        apply_home_tabs(&mut layout, &b, |_| true);
        assert_eq!(home_tabs(&layout), Some(b));
        assert_eq!(
            layout.group_containing(FILES),
            original.group_containing(FILES)
        );
        assert!(!layout.contains("patch.dashboard"));
        apply_home_tabs(&mut layout, &a, |_| true);
        assert_eq!(layout, original);
    }

    #[test]
    fn a_closed_home_stays_closed_and_a_missing_patch_falls_back() {
        let missing = HomeTabs {
            panels: vec!["patch.gone".into(), FILES.into()],
            selected: "patch.gone".into(),
            ..Default::default()
        };
        let mut layout = crate::shell::default_layout();
        apply_home_tabs(&mut layout, &missing, |id| id != "patch.gone");
        assert_eq!(layout.group(HOME_PANE).unwrap().selected, HIGHLIGHTS);
        assert!(!layout.contains("patch.gone"));
        for panel in [FILES, HIGHLIGHTS] {
            layout.close(panel);
        }
        let closed = layout.clone();
        apply_home_tabs(&mut layout, &missing, |_| true);
        assert_eq!(layout, closed);
    }

    #[test]
    fn the_task_detail_is_a_home_tab() {
        let mut layout = crate::shell::default_layout();
        layout.add(TASK_DETAIL, DockDrop::tab(HOME_PANE));
        let with_task = home_tabs(&layout).unwrap();
        assert!(with_task.panels.iter().any(|p| p == TASK_DETAIL));

        apply_home_tabs(
            &mut layout,
            &HomeTabs {
                panels: vec![HIGHLIGHTS.into()],
                selected: HIGHLIGHTS.into(),
                ..Default::default()
            },
            |_| true,
        );
        assert!(!layout.contains(TASK_DETAIL));

        apply_home_tabs(&mut layout, &with_task, |panel| panel != TASK_DETAIL);
        assert!(!layout.contains(TASK_DETAIL));

        apply_home_tabs(&mut layout, &with_task, |_| true);
        assert!(layout
            .group(HOME_PANE)
            .unwrap()
            .panels
            .iter()
            .any(|p| p == TASK_DETAIL));
    }

    #[test]
    fn hiding_home_tabs_keeps_other_tabs_without_saving_over_hidden_threads() {
        let mut layout = crate::shell::default_layout();
        let other_thread = super::thread_panel("other-thread");
        for panel in [TERMINAL, &other_thread, FILES] {
            layout.add(panel, DockDrop::tab(HOME_PANE));
        }
        let mut panels = ThreadPanels::default();
        let thread_a = panels.home_tabs_to_save(&layout).unwrap();
        let thread_b = HomeTabs {
            panels: vec![HIGHLIGHTS.into(), BROWSER.into()],
            selected: BROWSER.into(),
            ..Default::default()
        };

        panels.hide_home_tabs(&mut layout);
        let hidden = layout.clone();
        let group = hidden.group(HOME_PANE).unwrap();
        assert_eq!(group.panels, vec![TERMINAL, other_thread.as_str()]);
        assert!(panels.home_tabs_to_save(&layout).is_none());

        apply_home_tabs(&mut layout, &thread_b, |_| true);
        assert_eq!(layout, hidden, "switching with home tabs hidden");
        assert!(panels.home_tabs_to_save(&layout).is_none());

        start_showing_home(&mut layout);
        apply_home_tabs(&mut layout, &thread_b, |_| true);
        assert_eq!(home_tabs(&layout), Some(thread_b));
        assert_eq!(layout.group(HOME_PANE).unwrap().selected, BROWSER);
        assert!(layout.contains(TERMINAL) && layout.contains(&other_thread));

        apply_home_tabs(&mut layout, &thread_a, |_| true);
        assert_eq!(home_tabs(&layout), Some(thread_a));
        assert_eq!(layout.group(HOME_PANE).unwrap().selected, FILES);
    }

    #[test]
    fn replacing_home_tabs_marks_a_review_as_away() {
        let review = "threadbear.review:thread-a".to_owned();
        let mut layout = crate::shell::default_layout();
        layout.add(&review, DockDrop::tab(HOME_PANE));
        let before = layout.clone();
        apply_home_tabs(
            &mut layout,
            &HomeTabs {
                panels: vec![HIGHLIGHTS.into()],
                selected: HIGHLIGHTS.into(),
                ..Default::default()
            },
            |_| true,
        );
        let mut panels = ThreadPanels::default();
        panels.note_reviews_away(&before, &layout);
        assert!(panels.reviews_away.contains("thread-a"));
    }

    #[test]
    fn hiding_home_tabs_marks_a_review_as_away() {
        let review = "threadbear.review:thread-a".to_owned();
        let mut layout = crate::shell::default_layout();
        layout.add(&review, DockDrop::tab(HOME_PANE));
        let mut panels = ThreadPanels::default();
        panels.hide_home_tabs(&mut layout);
        assert!(!layout.contains(&review));
        assert!(panels.reviews_away.contains("thread-a"));
    }

    #[test]
    fn pinned_selection_and_detached_panels_survive_switches() {
        let mut layout = crate::shell::default_layout();
        let pin = crate::pinned_panels::pinned_panel("thread-a", "patch.dashboard");
        layout.add(&pin, DockDrop::tab(HOME_PANE));
        let file = threadbear_core::highlights::file_panel("/src/main.rs");
        let pr = threadbear_core::pull_requests::PrRef::parse("https://github.com/acme/app/pull/1")
            .unwrap()
            .panel_id();
        layout.add(&file, DockDrop::window(DockEdge::Bottom));
        let a = HomeTabs {
            panels: vec![HIGHLIGHTS.into(), file.clone(), pr.clone()],
            selected: pr.clone(),
            ..Default::default()
        };
        apply_home_tabs(&mut layout, &a, |_| true);
        assert_eq!(
            layout.group(HOME_PANE).unwrap().panels,
            vec![HIGHLIGHTS, pr.as_str(), &pin]
        );
        assert_eq!(layout.group(HOME_PANE).unwrap().selected, pin);
        assert_ne!(layout.group_containing(&file).unwrap().id, HOME_PANE);
    }
}

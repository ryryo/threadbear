use super::*;
use crate::web_panels::{self, BrowserTab};
use gpui_kit::component::menu::ContextMenuExt as _;

#[derive(Clone)]
struct TabDrag {
    thread: String,
    tab: String,
    title: SharedString,
}

impl Render for TabDrag {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        div()
            .max_w(px(150.))
            .px(px(8.))
            .py(px(4.))
            .rounded(px(5.))
            .bg(palette(cx).hover)
            .text_size(px(style::size::LABEL))
            .truncate()
            .child(self.title.clone())
    }
}

#[derive(Clone, Copy)]
pub(super) enum Navigation {
    Back,
    Forward,
    Reload,
    HardReload,
    Stop,
}

fn button(id: &'static str, symbol: &str, tip: &str) -> Button {
    Button::new(id)
        .icon(crate::icons::symbol(symbol))
        .small()
        .ghost()
        .tooltip(tip.to_owned())
        .accessibility_label(tip.to_owned())
}

/// Menu actions run back in the Browser window after the popup closes.
fn action(
    label: impl Into<SharedString>,
    owner: AnyWindowHandle,
    side: WeakEntity<SidePane>,
    run: impl Fn(&mut SidePane, &mut Window, &mut Context<SidePane>) + 'static,
) -> PopupMenuItem {
    let run = Rc::new(run);
    PopupMenuItem::new(label).on_click(move |_, _, cx| {
        let side = side.clone();
        let run = run.clone();
        cx.defer(move |cx| {
            let _ = owner.update(cx, |_, window, cx| {
                let _ = side.update(cx, |this, cx| run(this, window, cx));
            });
        });
    })
}

fn refusal_note(reason: String) -> PopupMenuItem {
    let reason = SharedString::from(reason);
    PopupMenuItem::element(move |_, cx| {
        div()
            .w(px(224.))
            .py(px(3.))
            .whitespace_normal()
            .text_color(palette(cx).secondary)
            .text_size(px(style::size::LABEL))
            .child(reason.clone())
    })
    .disabled(true)
}

impl SidePane {
    pub(super) fn focus_browser_header(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        window.focus(&self.browser.focus(cx), cx);
        web_panels::keyboard_to_app(window);
    }

    pub(super) fn render_embedded_tabs(
        &mut self,
        thread: &ThreadSummary,
        tabs: &[BrowserTab],
        selected: Option<&str>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let full = web_panels::browser_at_capacity(cx);
        let selected_position = selected.and_then(|id| {
            tabs.iter()
                .position(|tab| tab.id == id)
                .map(|index| (id.to_owned(), index))
        });
        if selected_position != self.browser.tab_scroll_selection {
            if let Some((_, index)) = &selected_position {
                self.browser.tab_scroll.scroll_to_item(*index);
            }
            self.browser.tab_scroll_selection = selected_position;
        }
        let strip = h_flex()
            .id(SharedString::from(format!(
                "browser-tab-strip-{}",
                thread.id
            )))
            .track_scroll(&self.browser.tab_scroll)
            .min_w_0()
            .flex_1()
            .overflow_x_scroll()
            .items_center()
            .gap(px(3.))
            .children(tabs.iter().enumerate().map(|(index, tab)| {
                self.render_embedded_tab(&thread.id, tab, index, selected, cx)
            }));
        h_flex()
            .h(px(32.))
            .px(px(6.))
            .gap(px(4.))
            .flex_none()
            .items_center()
            .child(strip)
            .child(
                h_flex()
                    .flex_none()
                    .child(
                        button(
                            "browser-new-tab",
                            "plus",
                            if full {
                                tr!("The Browser tab limit has been reached")
                            } else {
                                tr!("New Browser tab")
                            },
                        )
                        .disabled(full)
                        .on_click(cx.listener(|this, _, window, cx| {
                            this.cancel_browser_note();
                            this.browser_new_tab(window, cx);
                        })),
                    )
                    .child(self.browser_new_tab_menu(thread, window, cx)),
            )
    }

    fn render_embedded_tab(
        &self,
        thread: &str,
        tab: &BrowserTab,
        index: usize,
        selected: Option<&str>,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let title = web_panels::browser_tab_page(thread, &tab.id, cx)
            .map(|page| page.title())
            .filter(|title| !title.is_empty())
            .unwrap_or_else(|| format!("{} {}", tr!("Tab"), index + 1));
        let title = title.chars().take(32).collect::<String>();
        let show_tip = threadbear_core::trf!("Show Browser tab {title}", title = title);
        let close_tip = threadbear_core::trf!("Close Browser tab {title}", title = title);
        let pinned = self.browser.pinned.contains(&tab.id);
        let active = selected == Some(tab.id.as_str());
        let drag = TabDrag {
            thread: thread.to_owned(),
            tab: tab.id.clone(),
            title: title.into(),
        };
        let select = drag.clone();
        let drop_target = drag.clone();
        let target = drag.clone();
        let side = cx.entity().downgrade();
        let group = SharedString::from(format!("browser-tab-{}", tab.id));
        let p = palette(cx);
        let close_id = tab.id.clone();
        let close = cx.listener(move |this, _, window, cx| {
            this.cancel_browser_note();
            this.browser_close_tab(&close_id, window, cx);
        });

        h_flex()
            .id(group.clone())
            .group(group.clone())
            .min_w(px(if pinned { 56. } else { 86. }))
            .max_w(px(if pinned { 105. } else { 156. }))
            .h(px(26.))
            .items_center()
            .rounded(px(5.))
            .when(active, |tab| tab.bg(p.hover))
            .hover(move |tab| tab.bg(p.hover))
            .on_drag(drag.clone(), |drag, _, _, cx| cx.new(|_| drag.clone()))
            .drag_over::<TabDrag>(move |style, _, _, _| {
                style.bg(p.hover).border_b_1().border_color(p.secondary)
            })
            .on_drop(cx.listener(move |this, drag: &TabDrag, _, cx| {
                if drag.thread == drop_target.thread {
                    this.browser_move_target(&drag.thread, &drag.tab, &drop_target.tab, cx);
                }
            }))
            .child(
                tipped_as(
                    div().id(tab.id.clone()).aria_selected(active),
                    show_tip,
                    Role::Tab,
                )
                .flex()
                .flex_1()
                .min_w_0()
                .h_full()
                .items_center()
                .gap(px(4.))
                .px(px(6.))
                .cursor_pointer()
                .when(pinned, |d| {
                    d.child(
                        crate::icons::symbol("pin")
                            .size(px(10.))
                            .text_color(p.secondary),
                    )
                })
                .when(tab.profile_id().is_some() || tab.isolated, |d| {
                    d.child(
                        div()
                            .flex_none()
                            .size(px(7.))
                            .rounded_full()
                            .when(tab.isolated, |dot| {
                                dot.border_1().border_dashed().border_color(p.secondary)
                            })
                            .when(!tab.isolated, |dot| dot.bg(profile_color(tab))),
                    )
                })
                .child(
                    div()
                        .min_w_0()
                        .text_size(px(style::size::LABEL))
                        .truncate()
                        .child(drag.title),
                )
                .on_click(cx.listener(move |this, _, window, cx| {
                    this.focus_browser_header(window, cx);
                    this.cancel_browser_note();
                    web_panels::browser_select(&select.thread, &select.tab, cx);
                    this.browser_note_shown(&select.thread, cx);
                    this.browser_close_find_with(false, cx);
                    this.save_browser_lifetime(&select.thread, cx);
                    cx.notify();
                })),
            )
            .when(!pinned, |d| {
                d.child(
                    div()
                        .flex_none()
                        .when(!active, |b| {
                            b.invisible().group_hover(group, |b| b.visible())
                        })
                        .child(
                            Button::new(SharedString::from(format!("browser-close-{}", tab.id)))
                                .icon(crate::icons::symbol("xmark"))
                                .small()
                                .ghost()
                                .tooltip(close_tip.clone())
                                .accessibility_label(close_tip)
                                .on_click(close),
                        ),
                )
            })
            .context_menu(move |menu, window, cx| {
                Self::browser_tab_menu(menu, &target, side.clone(), window, cx)
            })
    }

    fn browser_tab_menu(
        menu: PopupMenu,
        target: &TabDrag,
        side: WeakEntity<Self>,
        window: &mut Window,
        cx: &App,
    ) -> PopupMenu {
        let Some(pane) = side.upgrade() else {
            return menu;
        };
        let browser = &pane.read(cx).browser;
        let tabs = browser.shown_tabs(&target.thread, cx);
        let Some(index) = tabs.iter().position(|tab| tab.id == target.tab) else {
            return menu;
        };
        let pinned = browser.pinned.contains(&target.tab);
        let full = web_panels::browser_at_capacity(cx);
        let owner = window.window_handle();
        let pin = target.clone();
        let duplicate = target.clone();
        let close = target.clone();
        let mut menu = menu
            .item(action(
                if pinned { tr!("Unpin") } else { tr!("Pin") },
                owner,
                side.clone(),
                move |this, window, cx| {
                    this.focus_browser_header(window, cx);
                    if web_panels::browser_tab(&pin.thread, &pin.tab, cx).is_some() {
                        this.browser.toggle_pin(&pin.thread, &pin.tab, cx);
                        this.save_browser_lifetime(&pin.thread, cx);
                    }
                },
            ))
            .item(
                action(
                    tr!("Duplicate"),
                    owner,
                    side.clone(),
                    move |this, window, cx| {
                        this.focus_browser_header(window, cx);
                        this.cancel_browser_note();
                        this.browser_duplicate_target(&duplicate.thread, &duplicate.tab, cx);
                    },
                )
                .disabled(full),
            );
        for (label, adjacent) in [
            (tr!("Move left"), index.checked_sub(1)),
            (tr!("Move right"), index.checked_add(1)),
        ] {
            let neighbor = adjacent
                .and_then(|i| tabs.get(i))
                .filter(|tab| browser.pinned.contains(&tab.id) == pinned);
            let entry = if let Some(neighbor) = neighbor {
                let id = neighbor.id.clone();
                let tab = target.clone();
                action(label, owner, side.clone(), move |this, window, cx| {
                    this.focus_browser_header(window, cx);
                    this.browser_move_target(&tab.thread, &tab.tab, &id, cx);
                })
            } else {
                PopupMenuItem::new(label).disabled(true)
            };
            menu = menu.item(entry);
        }
        menu.separator()
            .item(
                action(
                    tr!("Close others"),
                    owner,
                    side.clone(),
                    move |this, window, cx| {
                        this.focus_browser_header(window, cx);
                        this.browser_close_other_tabs(&close.thread, &close.tab, window, cx);
                    },
                )
                .disabled(
                    !tabs
                        .iter()
                        .any(|tab| tab.id != target.tab && !browser.pinned.contains(&tab.id)),
                ),
            )
            .item(Self::browser_reopen_menu_item(
                &target.thread,
                owner,
                &side,
                cx,
            ))
    }

    pub(super) fn browser_reopen_menu_item(
        thread: &str,
        owner: AnyWindowHandle,
        side: &WeakEntity<Self>,
        cx: &App,
    ) -> PopupMenuItem {
        let can_reopen = !web_panels::browser_at_capacity(cx)
            && side
                .upgrade()
                .is_some_and(|pane| pane.read(cx).browser.last_closed(thread).is_some());
        let thread = thread.to_owned();
        action(
            tr!("Reopen closed tab"),
            owner,
            side.clone(),
            move |this, window, cx| {
                if this.thread(cx).is_some_and(|current| current.id == thread) {
                    this.focus_browser_header(window, cx);
                    this.browser_reopen_tab(cx);
                }
            },
        )
        .disabled(!can_reopen)
    }

    fn browser_move_target(
        &mut self,
        thread: &str,
        source: &str,
        target: &str,
        cx: &mut Context<Self>,
    ) {
        if source == target
            || self.browser.pinned.contains(source) != self.browser.pinned.contains(target)
        {
            return;
        }
        let mut tabs = self.browser.ordered_tabs(thread, cx);
        let (Some(from), Some(to)) = (
            tabs.iter().position(|tab| tab.id == source),
            tabs.iter().position(|tab| tab.id == target),
        ) else {
            return;
        };
        let tab = tabs.remove(from);
        tabs.insert(to, tab);
        self.browser.set_order(thread, &tabs);
        self.save_browser_lifetime(thread, cx);
        cx.notify();
    }
}

fn profile_color(tab: &BrowserTab) -> Hsla {
    let hash = tab.profile_id().map_or(0, |id| {
        id.as_str().bytes().fold(0_u32, |hash, byte| {
            hash.wrapping_mul(31).wrapping_add(u32::from(byte))
        })
    });
    hsla((hash % 360) as f32 / 360., 0.55, 0.55, 1.)
}

impl SidePane {
    pub(super) fn render_browser_address_row(
        &self,
        thread: &str,
        address: AnyElement,
        tab: Option<&BrowserTab>,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let page = web_panels::browser_page(thread, cx);
        let loading = page.as_ref().is_some_and(|page| page.loading());
        let can_comment = page.is_some() && !loading;
        let profile = tab.and_then(|tab| {
            if tab.isolated {
                Some(tr!("Temporary tab").to_owned())
            } else {
                web_panels::browser_profile_label(thread, tab, cx)
            }
        });
        let reload_tip = if loading {
            tr!("Stop loading this page")
        } else {
            tr!("Reload this page")
        };
        let reload_id = if loading {
            "browser-stop"
        } else {
            "browser-reload"
        };
        h_flex()
            .id("browser-url-row")
            .h(px(ADDRESS_ROW_HEIGHT))
            .px(px(6.))
            .gap(px(2.))
            .flex_none()
            .items_center()
            .child(
                button("browser-back", "chevron.left", tr!("Go back"))
                    .disabled(!page.as_ref().is_some_and(|page| page.can_go_back()))
                    .on_click(
                        cx.listener(|this, _, _, cx| this.browser_navigate(Navigation::Back, cx)),
                    ),
            )
            .child(
                button("browser-forward", "chevron.right", tr!("Go forward"))
                    .disabled(!page.as_ref().is_some_and(|page| page.can_go_forward()))
                    .on_click(
                        cx.listener(|this, _, _, cx| {
                            this.browser_navigate(Navigation::Forward, cx)
                        }),
                    ),
            )
            .child(
                button(
                    reload_id,
                    if loading { "xmark" } else { "arrow.clockwise" },
                    reload_tip,
                )
                .disabled(page.is_none())
                .on_click(cx.listener(move |this, click: &ClickEvent, _, cx| {
                    this.browser_navigate(
                        if loading {
                            Navigation::Stop
                        } else if click.modifiers().shift {
                            Navigation::HardReload
                        } else {
                            Navigation::Reload
                        },
                        cx,
                    );
                })),
            )
            .child(
                h_flex()
                    .flex_1()
                    .min_w_0()
                    .items_center()
                    .gap(px(3.))
                    .child(address)
                    .when_some(profile, |row, profile| {
                        row.child(
                            tipped_as(
                                div().id("browser-active-profile"),
                                threadbear_core::trf!("Browser profile: {name}", name = profile),
                                Role::GenericContainer,
                            )
                            .max_w(px(68.))
                            .px(px(4.))
                            .rounded(px(4.))
                            .bg(palette(cx).hover)
                            .text_color(palette(cx).secondary)
                            .text_size(px(11.))
                            .truncate()
                            .child(profile),
                        )
                    }),
            )
            .when(can_comment, |row| {
                row.child(self.browser_comment_buttons(window, cx))
            })
            .child(self.browser_overflow(thread, window, cx))
    }

    fn browser_comment_buttons(&self, window: &Window, cx: &mut Context<Self>) -> impl IntoElement {
        let side = cx.entity().downgrade();
        let owner = window.window_handle();
        let disabled = self.browser_pick.is_some();
        h_flex()
            .flex_none()
            .items_center()
            .child(
                button(
                    "browser-comment-element",
                    "scope",
                    tr!("Mark an element for this thread"),
                )
                .when(self.width >= 470., |b| b.label(tr!("Comment")))
                .disabled(disabled)
                .on_click(
                    cx.listener(|this, _, window, cx| this.start_browser_note(true, window, cx)),
                ),
            )
            .child(
                button(
                    "browser-comment-menu",
                    "chevron.down",
                    tr!("Page comment options"),
                )
                .disabled(disabled)
                .dropdown_menu(move |menu: PopupMenu, _, _| {
                    menu.item(action(
                        tr!("Pick element"),
                        owner,
                        side.clone(),
                        |this, window, cx| this.start_browser_note(true, window, cx),
                    ))
                    .item(action(
                        tr!("Select area"),
                        owner,
                        side.clone(),
                        |this, window, cx| this.start_browser_note(false, window, cx),
                    ))
                }),
            )
    }

    fn browser_overflow(
        &self,
        thread: &str,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let side = cx.entity().downgrade();
        let owner = window.window_handle();
        let thread = thread.to_owned();
        button(
            "browser-more-actions",
            "ellipsis",
            tr!("More Browser actions"),
        )
        .dropdown_menu_with_anchor(Anchor::TopRight, move |menu: PopupMenu, _, cx| {
            let menu = menu.max_w(px(270.));
            let Some(pane) = side.upgrade() else {
                return menu;
            };
            let picking = pane.read(cx).browser_pick.is_some();
            let tab = web_panels::browser_selected(&thread, cx)
                .and_then(|id| web_panels::browser_tab(&thread, &id, cx));
            let page = web_panels::browser_page(&thread, cx);
            let ready = page.as_ref().is_some_and(|page| !page.loading());
            let url = page
                .as_ref()
                .map(|page| page.address())
                .filter(|url| !url.is_empty())
                .or_else(|| tab.as_ref().map(|tab| tab.url.clone()))
                .unwrap_or_default();
            let history_thread = thread.clone();
            let mut menu = menu
                .item(
                    action(tr!("Find"), owner, side.clone(), |this, window, cx| {
                        this.browser_open_find(window, cx)
                    })
                    .disabled(!ready),
                )
                .item(action(
                    tr!("History"),
                    owner,
                    side.clone(),
                    move |this, window, cx| {
                        this.focus_browser_header(window, cx);
                        this.browser_open_history(&history_thread, cx);
                    },
                ));
            if !url.is_empty() {
                let external = url.clone();
                menu = menu.item(PopupMenuItem::new(tr!("Open in browser")).on_click(
                    move |_, _, cx| {
                        crate::open_gate::open_web(&external, cx);
                    },
                ));
                if crate::open_gate::can_open_chrome()
                    && crate::reply_links::browser_name().as_deref() != Some("Google Chrome")
                {
                    let chrome = url;
                    menu = menu.item(
                        PopupMenuItem::new(tr!("Open this URL in Google Chrome"))
                            .on_click(move |_, _, cx| crate::open_gate::open_chrome(&chrome, cx)),
                    );
                }
            }
            menu = menu.separator();
            if let Some(tab) = &tab {
                menu = Self::browser_diagnostic_menu(
                    menu, &thread, &tab.id, picking, owner, &side, cx,
                );
            }
            menu = menu
                .item(
                    action(tr!("Hard reload"), owner, side.clone(), |this, _, cx| {
                        this.browser_navigate(Navigation::HardReload, cx);
                    })
                    .disabled(!ready),
                )
                .item(
                    action(tr!("Edit"), owner, side.clone(), |this, window, cx| {
                        this.focus_browser_header(window, cx);
                        this.browser.edit_open = !this.browser.edit_open;
                        cx.notify();
                    })
                    .disabled(page.is_none()),
                );
            if let Some(tab) = tab.filter(|tab| !tab.url.is_empty()) {
                let control = tab.control;
                let human = control.human.get();
                menu = menu.separator().item(
                    PopupMenuItem::new(Self::browser_control_text(human).0)
                        .disabled(human && control.mutating())
                        .on_click(move |_, window, _| {
                            Self::set_browser_control(&control, human);
                            window.refresh();
                        }),
                );
                #[cfg(target_os = "macos")]
                {
                    let state = web_panels::site_data_button_plan(&thread, &tab.id, cx);
                    let reason = state
                        .as_ref()
                        .err()
                        .map(|reason| site_data_refusal(*reason));
                    let thread = thread.clone();
                    let id = tab.id;
                    menu = menu.separator().item(
                        action(
                            tr!("Reset site data for this page"),
                            owner,
                            side.clone(),
                            move |this, window, cx| {
                                this.focus_browser_header(window, cx);
                                this.browser_site_data_dialog(&thread, &id, window, cx);
                            },
                        )
                        .disabled(reason.is_some()),
                    );
                    if let Some(reason) = reason {
                        menu = menu.item(refusal_note(reason));
                    }
                }
            }
            menu
        })
    }

    fn browser_diagnostic_menu(
        mut menu: PopupMenu,
        thread: &str,
        id: &str,
        picking: bool,
        owner: AnyWindowHandle,
        side: &WeakEntity<Self>,
        cx: &App,
    ) -> PopupMenu {
        let state = web_panels::browser_inspector_state(thread, cx);
        let inspect_reason = if picking {
            Some(tr!("Finish the page comment before inspecting this page").into())
        } else {
            state
                .as_ref()
                .err()
                .map(|reason| inspector_refusal(*reason))
        };
        let inspect_thread = thread.to_owned();
        let inspect_id = id.to_owned();
        menu = menu.item(
            action(
                if matches!(state, Ok(true)) {
                    tr!("Close inspector")
                } else {
                    tr!("Inspect")
                },
                owner,
                side.clone(),
                move |this, window, cx| {
                    this.focus_browser_header(window, cx);
                    this.browser_toggle_inspector(&inspect_thread, &inspect_id, cx);
                },
            )
            .disabled(inspect_reason.is_some()),
        );
        if let Some(reason) = inspect_reason {
            menu = menu.item(refusal_note(reason));
        }
        #[cfg(target_os = "macos")]
        {
            let pip_reason = if picking {
                Some(tr!("Finish the page comment before opening picture in picture").into())
            } else {
                web_panels::browser_picture_in_picture_state(thread, id, cx)
                    .err()
                    .map(picture_in_picture_refusal)
            };
            let thread = thread.to_owned();
            let id = id.to_owned();
            menu = menu.item(
                action(
                    tr!("Picture in picture"),
                    owner,
                    side.clone(),
                    move |this, _, cx| {
                        this.browser_open_picture_in_picture(&thread, &id, cx);
                    },
                )
                .disabled(pip_reason.is_some()),
            );
            if let Some(reason) = pip_reason {
                menu = menu.item(refusal_note(reason));
            }
        }
        menu
    }

    fn browser_control_text(human: bool) -> (&'static str, &'static str) {
        if human {
            (
                tr!("Return to agent"),
                tr!("Let the agent resume this Browser tab"),
            )
        } else {
            (
                tr!("Take control"),
                tr!("Pause agent actions on this Browser tab"),
            )
        }
    }

    fn set_browser_control(control: &crate::browser_direct::TabControl, human: bool) {
        if control.human.get() == human && !(human && control.mutating()) {
            control.set_human(!human);
        }
    }

    pub(super) fn render_browser_control_banner(
        tab: Option<&BrowserTab>,
        cx: &App,
    ) -> Option<AnyElement> {
        let control = tab.filter(|tab| !tab.url.is_empty())?.control.clone();
        let human = control.human.get();
        if !(human || control.active() || control.mutating()) {
            return None;
        }
        let (label, tip) = Self::browser_control_text(human);
        let p = palette(cx);
        Some(
            h_flex()
                .id("browser-control-banner")
                .flex_none()
                .items_center()
                .mx(px(6.))
                .mb(px(3.))
                .px(px(6.))
                .py(px(3.))
                .gap(px(6.))
                .rounded(px(5.))
                .bg(if human {
                    p.hover
                } else {
                    p.accent.opacity(0.12)
                })
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .truncate()
                        .text_size(px(style::size::LABEL))
                        .text_color(p.secondary)
                        .child(if human {
                            tr!("Manual control")
                        } else {
                            tr!("Agent is using this tab")
                        }),
                )
                .child(
                    PushButton::new("browser-tab-control", label, tip)
                        .small()
                        .disabled(human && control.mutating())
                        .render(cx, move |_, window, _| {
                            Self::set_browser_control(&control, human);
                            window.refresh();
                        }),
                )
                .into_any_element(),
        )
    }

    pub(super) fn browser_navigate(&mut self, navigation: Navigation, cx: &mut Context<Self>) {
        let Some(thread) = self.thread(cx) else {
            return;
        };
        let Some(id) = web_panels::browser_selected(&thread.id, cx) else {
            return;
        };
        let Some(tab) = web_panels::browser_tab(&thread.id, &id, cx) else {
            return;
        };
        let Some(page) = web_panels::browser_tab_page(&thread.id, &id, cx) else {
            return;
        };
        let allowed = match navigation {
            Navigation::Back => page.can_go_back(),
            Navigation::Forward => page.can_go_forward(),
            Navigation::HardReload => !page.loading(),
            Navigation::Reload | Navigation::Stop => true,
        };
        if !allowed {
            return;
        }
        self.browser_close_find_with(false, cx);
        tab.control.invalidate();
        match navigation {
            Navigation::Back => page.go_back(),
            Navigation::Forward => page.go_forward(),
            Navigation::Reload => page.reload_current(),
            Navigation::HardReload => {
                drop(page.devtools("Page.reload", json!({ "ignoreCache": true })))
            }
            Navigation::Stop => drop(page.devtools("Page.stopLoading", json!({}))),
        }
    }
}

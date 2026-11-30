Feature: Direct control of embedded Browser tabs
  As someone using the Browser panel while an agent works
  I can keep browsing one tab while the agent operates a different tab in this thread.

  Background:
    Given the app is connected to a runner with the demo threads
    And the web runtime is installed

  @browser.direct @panel.web @web-runtime @swift-pending
  Scenario: Quitting with live browser tabs shuts down Chromium
    Given the Browser has two live tabs in this thread
    When the app quits
    Then Chromium shuts down before the app exits

  @browser.direct @panel.web @web-runtime @swift-pending
  Scenario: One direct open waits for Chromium to start
    Given this thread has no embedded Browser tabs
    When the agent opens an embedded Browser tab once
    Then the new page loads in the background without changing the selected pane

  @browser.direct @panel.web @web-runtime @swift-pending
  Scenario: An agent can inspect, fill, click and navigate the hidden tab
    Given the Browser has two live tabs in this thread
    And tab B is visible with an unfinished chat draft
    When the agent snapshots and fills the form in embedded tab A
    And clicks its button and navigates embedded tab A
    Then the embedded tab A has the expected form result and destination
    And embedded tab B, the chat draft and the native focus do not change

  @browser.direct @panel.web @web-runtime @swift-pending
  Scenario: Old element references never select a replacement element
    Given the Browser has two live tabs in this thread
    When the agent snapshots a control in embedded tab A and reloads its page
    Then activating the old element reference fails before dispatch
    And using the reference on tab B fails before dispatch

  @browser.direct @panel.web @web-runtime @swift-pending
  Scenario: A tab in human handoff is still available for inspection
    Given the Browser has two live tabs in this thread
    When the agent hands embedded tab A to the user
    Then the agent can still inspect embedded tab A
    But the agent cannot change embedded tab A until control is released
    And embedded tab B remains available to the agent
    When I select embedded tab A and return it to the agent
    Then its pre-handoff element reference is still invalid
    And a fresh snapshot works on embedded tab A

  @browser.direct @panel.web @web-runtime @swift-pending
  Scenario: A new agent tab starts muted without replacing a visible tab
    Given the Browser has two live tabs in this thread
    When the agent opens a third embedded page in the background
    Then a safe Browser screenshot is returned as a PNG

  @browser.direct @panel.web @web-runtime @swift-pending
  Scenario: DOM clicking respects the page's hit target
    Given the Browser has two live tabs in this thread
    When an overlay covers the button in embedded tab A
    Then the agent cannot click through the overlay

  @browser.direct @panel.web @web-runtime @swift-pending
  Scenario: Returning to the same address does not revive old references
    Given the Browser has two live tabs in this thread
    When the agent snapshots a button and the page changes history twice
    Then activating the old element reference fails before dispatch

  @browser.direct @panel.web @web-runtime @swift-pending
  Scenario: An unknown closed component suppresses page capture
    Given the Browser has two live tabs in this thread
    When a page adds a private closed shadow tree
    Then neither a snapshot nor an image exposes that closed tree

  @browser.direct @panel.web @web-runtime @swift-pending
  Scenario: Pending direct clicks do not overlap user input on the same native page
    Given the Browser has two live tabs in this thread
    When I display tab A while the agent is clicking a slow button
    Then AppKit holds native input on tab A until the agent action ends

  @browser.direct @panel.web @web-runtime @swift-pending
  Scenario: Handing off a hidden tab drops its waiting mutations
    Given the Browser has two live tabs in this thread
    When the agent queues a second mutation behind a slow click in hidden tab A
    And hands hidden tab A to the user without selecting it
    Then the waiting mutation is not dispatched
    And tab B is still visible and its page is unchanged

  @browser.direct @panel.web @web-runtime @swift-pending
  Scenario: History operates on the hidden tab
    Given the Browser has two live tabs in this thread
    When the agent follows history in hidden tab A
    Then tab B is still visible and its page is unchanged

  @browser.direct @panel.web @web-runtime @swift-pending
  Scenario: A wait observes hidden content without replacing a reference
    Given the Browser has two live tabs in this thread
    When the agent observes a control and waits for a result in hidden tab A
    Then the original reference still works
    And tab B is still visible and its page is unchanged

  @browser.direct @panel.web @web-runtime @swift-pending
  Scenario: Form controls and nested scrolling stay in the hidden tab
    Given the Browser has two live tabs in this thread
    When the agent changes controls and scrolls a container in hidden tab A
    Then the form and container receive those changes
    And tab B is still visible and its page is unchanged

  @browser.direct @panel.web @web-runtime @swift-pending
  Scenario: PNG and JPEG capture stay on the requested hidden tab
    Given the Browser has two live tabs in this thread
    When the agent captures a clip and a viewport from the hidden safe tab
    Then the tab with protected values cannot be captured

  @browser.direct @panel.web @web-runtime @swift-pending
  Scenario: Browser diagnostics report events without console text or URL queries
    Given the Browser has two live tabs in this thread
    When the hidden Browser tab logs a message and makes a request
    Then Browser diagnostics include only the safe event metadata from that tab
    And tab B is still visible and its page is unchanged

  @browser.direct @panel.web @web-runtime @swift-pending
  Scenario: A tab's dialog can be answered while its click waits
    Given the Browser has two live tabs in this thread
    When the agent clicks a button that opens a prompt in hidden tab A
    Then only that prompt can be answered while the click waits
    And tab B is still visible and its page is unchanged

  @browser.direct @panel.web @web-runtime @swift-pending
  Scenario: Emulation changes a hidden tab independently of the pane width
    Given the Browser has two live tabs in this thread
    When the agent emulates a viewport and dark preference in tab A
    Then the emulation persists when the pane resizes and can be cleared

  @browser.direct @panel.web @web-runtime @swift-pending
  Scenario: Page zoom stays on its temporary same-origin tab at real pane widths
    Given the Browser has two live tabs in this thread
    When the agent opens two temporary same-origin tabs and zooms the first
    Then only the zoomed temporary tab changes and the shared tab refuses

  @browser.direct @browser.named_profiles @panel.web @web-runtime @swift-pending
  Scenario: Page zoom refuses a named profile before changing its page
    Given the Browser has two live tabs in this thread
    Then a same-origin page in a named profile refuses page zoom

  @browser.direct @panel.web @web-runtime @swift-pending
  Scenario: Scoped element inspection preserves hidden tab references
    Given the Browser has two live tabs in this thread
    When the agent reads semantic elements and a fresh reference in hidden tab A
    Then the original reference still works
    And tab B is still visible and its page is unchanged

  @browser.direct @panel.web @web-runtime @swift-pending
  Scenario: A transient highlight follows only a live public reference
    Given the Browser has two live tabs in this thread
    When the agent highlights a public control by its latest reference in hidden tab A
    Then the outline is bounded and clears on replacement or expiry
    And a stale or private reference cannot be outlined
    And a page-created closed root cannot be mistaken for the agent outline
    And tab B is still visible and its page is unchanged

  @browser.direct @panel.web @web-runtime @swift-pending
  Scenario: Child frame observation admits only same-origin visible frames
    Given the Browser has two live tabs in this thread
    When the agent observes same-origin, cross-origin and hidden child frames in hidden tab A
    Then only the admitted child frame is reported and tab B is unchanged

  @browser.direct @panel.web @web-runtime @swift-pending
  Scenario: Semantic observation includes live controls in an open shadow root
    Given the Browser has two live tabs in this thread
    When the agent compares a basic snapshot and semantic observation of an open shadow root in hidden tab A
    Then semantic observation exposes only the live public shadow reference and tab B is unchanged

  @browser.direct @panel.web @web-runtime @swift-pending
  Scenario: Full-page capture includes content below a hidden tab's viewport
    Given the Browser has two live tabs in this thread
    When the agent captures a tall page without selecting the hidden tab
    Then the PNG includes all three sections and leaves the scroll position unchanged
    And the tab with protected values cannot be captured in full

  @browser.direct @panel.web @web-runtime @swift-pending
  Scenario: PDF capture saves a path-free artifact from a hidden tab
    Given the Browser has two live tabs in this thread
    When the agent captures the hidden safe tab as a PDF
    Then the hidden page produces a bounded PDF for the conversation
    And the tab with protected values cannot be captured as a PDF
    And the hidden capture leaves the visible tab and page unchanged

  @browser.direct @panel.web @web-runtime @swift-pending
  Scenario: Offline and reduced motion stay on the requested tab
    Given the Browser has two live tabs in this thread
    When the agent takes hidden tab A offline and changes its motion preference
    Then only tab A loses network access and the agent can restore it

  @browser.direct @panel.web @web-runtime @swift-pending
  Scenario: An isolated Browser tab has its own site data
    Given the Browser has two live tabs in this thread
    When the agent opens two temporary tabs at the same local fixture
    Then only the tab that wrote the temporary site data can read it

  @browser.direct @panel.web @web-runtime @swift-pending
  Scenario: Native pointer events reach only the requested hidden Browser tab
    Given the Browser has two live tabs in this thread
    When the agent uses the native pointer on a control in hidden tab A
    Then the actual Chromium events keep their target without changing tab B

  @browser.direct @panel.web @web-runtime @swift-pending
  Scenario: Exact-node text insertion survives a focus change in hidden Browser tab A
    Given the Browser has two live tabs in this thread
    When the agent inserts committed text into a ref in hidden tab A while focus moves
    Then only the referenced field changes and no other field receives the text

  @browser.direct @browser.named_profiles @panel.web @web-runtime @web-runtime-fresh @swift-pending
  Scenario: Named profiles are conversation-scoped and open a separate background tab
    Given the Browser has two live tabs in this thread
    When the agent reads Browser profiles for this thread
    Then no named Browser profiles are listed
    And the displayed Browser pane is unchanged
    When the agent creates a named Browser profile "Work notes"
    Then the Browser profiles list "Work notes"
    And the displayed Browser pane is unchanged
    When the agent opens a named Browser tab in "Work notes"
    Then the named Browser tab is separate and hidden
    And the displayed Browser pane changed only by adding the background tab
    When the agent tries to open a named Browser tab with an unknown profile
    Then no named Browser tab is opened
    And the displayed Browser pane is unchanged
    And another conversation cannot see or open the named Browser profile

  @browser.direct @browser.named_profiles @panel.web @web-runtime @swift-pending
  Scenario: Named site data survives close and reopen and never reaches default or temporary tabs
    Given the Browser has two live tabs in this thread
    When the agent creates a named Browser profile "Data notes"
    And the agent opens a named Browser tab in "Data notes"
    And I name the named Browser tab "Named data"
    And the agent writes named site data in the named Browser tab
    Then the named Browser tab reads its site data
    And the default and temporary Browser tabs cannot read the named site data
    When I close the named Browser tab
    And the agent reopens a named Browser tab in the same profile
    Then the reopened named Browser tab has a new id and reads the same site data

  @browser.direct @browser.named_profiles @panel.web @web-runtime @swift-pending
  Scenario: A named Browser tab restores with its profile and fresh generation after restart
    Given the Browser has two live tabs in this thread
    When the agent creates a named Browser profile "Restart notes"
    And the agent opens a named Browser tab in "Restart notes"
    And I name the named Browser tab "Named restart"
    And the agent writes named site data in the named Browser tab
    And I show the named Browser tab
    And I remember the named Browser tab
    When the app is quit and opened again
    And I show the restored embedded Browser pane
    Then the named Browser tab comes back with a new id and reads the same site data

  @browser.direct @browser.named_profiles @panel.web @web-runtime @swift-pending
  Scenario: Another conversation's temporary tab cannot read named site data
    Given the Browser has two live tabs in this thread
    When the agent creates a named Browser profile "Owner notes"
    And the agent opens a named Browser tab in "Owner notes"
    And the agent writes named site data in the named Browser tab
    And another conversation opens a temporary Browser tab at the same local fixture
    Then that temporary Browser tab cannot read the named site data
    And another conversation cannot see or open the named Browser profile

  @browser.direct @panel.web @web-runtime @swift-pending @windows-pending @linux-pending
  Scenario: A hidden file offer is refused before native input
    Given the Browser has two live tabs in this thread
    When the agent asks for a file from the input in hidden tab A without showing it
    Then the hidden tab's file offer is refused before dispatch
    And tab B stays visible with no native chooser callback

  @browser.direct @panel.web @web-runtime @swift-pending @windows-pending @linux-pending
  Scenario: A visible file offer needs one fresh file-input reference and the person's picker
    Given the Browser has two live tabs in this thread
    When I select tab A for the file chooser
    And the agent asks for a file from the input in visible tab A
    Then the app offers one file choice scoped to tab A
    And a stale reference or tab B cannot ask again
    And the fixture's chosen descriptor is transferred once

  @browser.direct @panel.web @web-runtime @swift-pending @windows-pending @linux-pending
  Scenario: A replacement file input cannot receive a choice for the original node
    Given the Browser has two live tabs in this thread
    When I select tab A for the file chooser
    And the agent asks for a file from the input in visible tab A
    And the page replaces that file input at the same position
    Then the fixture's choice is refused and both file inputs stay empty

  # The loopback page exercises the macOS-owned download path in an isolated build.
  @browser.direct @panel.web @web-runtime @swift-pending @windows-pending @linux-pending
  Scenario: A typed Browser download becomes one conversation attachment
    Given the Browser has two live tabs in this thread
    When the fixture starts a typed owned download
    Then the typed download completes with known bytes
    When saving the typed download publishes one conversation attachment
    Then reading that artifact in its conversation returns known bytes
    And another receipt or thread cannot save or read it
    And a cancelled typed download cannot publish

  # The exact macOS CEF adapter is also checked without the Runner tool path.
  @browser.direct @panel.web @web-runtime @swift-pending @windows-pending @linux-pending
  Scenario: The owned download fixture is exact and cancels safely
    Given the Browser has two live tabs in this thread
    When the fixture starts the "attachment" owned download
    Then the fixture download is exact and private
    When the fixture starts the "redirect" owned download
    Then the fixture redirect cancels before the receiver
    When the fixture starts the "auth" owned download
    Then the fixture credential prompt is refused
    When the fixture starts the "wrong-size" owned download
    Then the fixture wrong-size download leaves no artifact
    When the fixture starts the "no-length" owned download
    Then the fixture no-length download leaves no artifact
    When the fixture starts the "navigation" owned download
    Then the fixture navigation cancels and leaves no artifact
    When the fixture starts the "close" owned download
    Then the fixture close cancels and leaves no artifact

  # Feasibility-only signed-Mac probe for the exact-node runtime proof.
  @browser.direct @browser.auth @panel.web @web-runtime @swift-pending @gpui-pending
  Scenario: The signed renderer reads one generated private file through the exact input
    Given the Browser has two live tabs in this thread
    When I select tab A for the file chooser
    And the fixture adds the exact file probe input in tab A
    And the fixture runs the exact file probe on tab A
    Then the renderer reads the generated bytes and the stale and other inputs stay empty

  @browser.direct @browser.auth @panel.web @web-runtime @swift-pending @gpui-pending
  Scenario: Another tab or conversation cannot receive the exact probe file
    Given the Browser has two live tabs in this thread
    When I select tab A for the file chooser
    And the fixture adds the exact file probe input in tab B
    And the fixture runs the exact file probe on tab B
    Then the other tab is refused and its input stays empty
    When another conversation opens a temporary Browser tab at the same local fixture
    And the fixture adds the exact file probe input in the other conversation
    And the fixture runs the exact file probe in the other conversation
    Then the other conversation is refused and its input stays empty

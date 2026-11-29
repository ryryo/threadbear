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
  Scenario: Scoped element inspection preserves hidden tab references
    Given the Browser has two live tabs in this thread
    When the agent reads semantic elements and a fresh reference in hidden tab A
    Then the original reference still works
    And tab B is still visible and its page is unchanged

  @browser.direct @panel.web @web-runtime @swift-pending
  Scenario: Full-page capture includes content below a hidden tab's viewport
    Given the Browser has two live tabs in this thread
    When the agent captures a tall page without selecting the hidden tab
    Then the PNG includes all three sections and leaves the scroll position unchanged
    And the tab with protected values cannot be captured in full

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
  Scenario: Native keyboard events reach only the focused field in hidden Browser tab A
    Given the Browser has two live tabs in this thread
    When the agent types into already-focused fields in hidden tab A
    Then the native key events keep their field without changing tab B

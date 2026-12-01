Feature: Browser tab controls and page navigation
  As someone using the Browser pane beside a thread
  I want to open, close, reopen, reorder and switch tabs, look through recent pages,
  find in the page and use its editing commands
  So I can keep several pages at hand and use them the way a browser works

  Background:
    Given the app is connected to a runner with the demo threads
    And the web runtime is installed

  # The Browser pane's own tabs are GPUI only (the Swift app is frozen without
  # them), and they live in the same CEF runtime as browser.direct.

  @browser.pages @panel.web @web-runtime @swift-pending
  Scenario: Open, choose and close Browser tabs from the strip
    Given the Browser has two pages open in this thread
    Then the Browser tab strip shows 2 tabs with "Video" selected
    When I choose the Browser tab "Panel home"
    Then the Browser tab strip shows "Panel home" selected
    When I close the Browser tab "Panel home"
    Then the Browser tab strip shows 1 tab with "Video" selected
    And the page at "Video" is showing

  @browser.pages @panel.web @web-runtime @swift-pending
  Scenario: Browser asks for Japanese by default and remembers a different language
    Then the Browser requests websites in "ja"
    When I open Settings on "general"
    And I press "Prefer English on websites" in Settings
    And the app is quit and opened again
    Then the Browser requests websites in "en-US"

  @browser.pages @panel.web @web-runtime @swift-pending
  Scenario: Reopen a closed Browser tab and duplicate the selected one
    Given the Browser has one page open in this thread
    When I close the selected Browser tab
    Then the Browser tab strip shows 0 tabs
    When I reopen the last closed Browser tab
    Then the Browser tab strip shows 1 tab at "Panel home"
    When I duplicate the selected Browser tab
    Then the Browser tab strip shows 2 tabs at "Panel home"

  @browser.pages @panel.web @web-runtime @swift-pending
  Scenario: Move and cycle Browser tabs without reloading their pages
    Given the Browser has two pages open in this thread
    When I move the selected Browser tab left
    Then the Browser tab strip lists "Video" then "Panel home"
    When I switch to the next Browser tab
    Then the Browser tab strip shows "Panel home" selected

  @browser.pages @panel.web @web-runtime @swift-pending
  Scenario: Drag a Browser tab to reorder it without changing selection
    Given the Browser has two pages open in this thread
    When I drag Browser tab "Panel home" onto "Video"
    Then the Browser tab strip lists "Video" then "Panel home"
    And the Browser tab strip shows "Video" selected

  @browser.pages @panel.web @web-runtime @swift-pending
  Scenario: A pinned Browser tab stays first and does not close
    Given the Browser has two pages open in this thread
    When I pin the selected Browser tab
    Then the Browser tab strip lists "Video" then "Panel home"
    And the Browser tab strip shows "Video" pinned
    When I try to close the pinned Browser tab with the keyboard
    Then the Browser tab strip shows 2 tabs with "Video" selected

  @browser.pages @panel.web @web-runtime @swift-pending
  Scenario: Extra tabs leave both Browser header rows in place
    Given the Browser has two pages open in this thread
    And the Browser also has four empty tabs
    Then the Browser tab strip shows 6 tabs
    And the Browser header keeps its controls on two rows

  @browser.pages @panel.web @web-runtime @swift-pending
  Scenario: The tab menu duplicates the background tab under the pointer
    Given the Browser has two pages open in this thread
    When I duplicate the background Browser tab "Panel home"
    Then the Browser tab strip shows 3 tabs with "Panel home" selected

  @browser.pages @panel.web @web-runtime @swift-pending
  Scenario: The Browser shows the manual control banner after taking control
    Given the Browser has one page open in this thread
    Then the Browser header keeps its controls on two rows
    When I take control from the Browser menu
    Then the Browser offers to return control to the agent

  @browser.pages @panel.web @web-runtime @swift-pending
  Scenario: Browser history lists visited pages and opens one
    Given the Browser has two pages open in this thread
    When I open Browser history
    Then Browser history lists "Panel home" and "Video"
    When I choose the Browser history page "Panel home"
    Then the page at "Panel home" is showing
    And Browser history is closed

  @browser.pages @panel.web @web-runtime @swift-pending
  Scenario: Find in the page counts matches, steps and closes on Escape
    Given the Browser page says "needle one and needle two"
    When I find "needle" in the page
    Then the Browser find bar says "needle: 1 of 2"
    When I press Enter in the Browser find bar
    Then the Browser find bar says "needle: 2 of 2"
    When I press Escape in the Browser find bar
    Then the Browser find bar is closed
    And the Browser page is still showing

  # These checks ask the same routing decision as the Inspect control. They
  # never open a separate window or take the system pointer or keyboard.
  @browser.pages @panel.web @web-runtime @swift-pending
  Scenario: The inspector route follows the selected ordinary page and refuses a closed tab
    Given the Browser has two pages open in this thread
    Then the inspector route accepts the selected Browser page
    When I close the selected Browser tab
    Then the inspector route refuses the closed Browser tab

  @browser.pages @panel.web @web-runtime @swift-pending
  Scenario: The inspector route refuses a page outside the Browser
    Given the Browser has one page open in this thread
    Then the inspector route refuses a page outside the Browser
    And the inspector route accepts the selected Browser page

  @browser.pages @panel.web @web-runtime @swift-pending
  Scenario: The inspector route refuses an uncommitted page
    Given the Browser has one page open in this thread
    When I open an empty Browser tab
    Then the inspector route refuses the uncommitted Browser page

  # The picture-in-picture route and sample never open a window or take the
  # keyboard. THREADBEAR_KEEP_BEHIND keeps the app behind the person's work;
  # the sample is the actual bounded JPEG from a selected local page. The
  # floating native window is checked separately on a visible isolated Mac.
  # The CEF/GPUI PiP window is macOS-only. These sample/route checks are held
  # for the signed actual run, not the background suite.
  @browser.pages @panel.web @web-runtime @swift-pending @linux-pending @windows-pending
  Scenario: Picture in picture samples the selected page without a window
    Given the Browser has two pages open in this thread
    Then the picture-in-picture route accepts the selected Browser page
    When I sample the selected Browser page in picture in picture
    Then the picture-in-picture sample is bounded and JPEG
    And the Browser tabs and selection are unchanged
    When I choose the Browser tab "Panel home"
    Then the picture-in-picture route accepts the selected Browser page
    Then the picture-in-picture route refuses the background Browser tab

  @browser.pages @panel.web @web-runtime @swift-pending @linux-pending @windows-pending
  Scenario: Picture in picture refuses an uncommitted page
    Given the Browser has one page open in this thread
    When I open an empty Browser tab
    Then the picture-in-picture route refuses the uncommitted Browser page

  # The route and button are structural (selection, committed page, control and
  # keyboard gates). The asynchronous screenshot gate runs in `sample` and in
  # the window's capture path, so they answer different questions.
  @browser.pages @panel.web @web-runtime @swift-pending @linux-pending @windows-pending
  Scenario: Picture in picture uses the existing screenshot privacy check
    Given the Browser has one page open in this thread
    Then the picture-in-picture route accepts the selected Browser page
    When the selected Browser page has a protected picture-in-picture fixture
    Then the picture-in-picture route stays structurally available
    Then the picture-in-picture sample refuses the protected page

  # CEF's Copy goes to Chromium's clipboard, which on a Mac is the real system
  # clipboard. The harness's `clipboard` command reads and writes that, so this
  # stays manual until it can run in an isolated clipboard environment.
  @manual @browser.pages @panel.web @web-runtime @swift-pending
  Scenario: Copy from the page with its editing controls
    Given the Browser page has "copy me" selected
    When I open the Browser editing controls
    And I copy from the Browser page
    Then the Browser clipboard holds "copy me"

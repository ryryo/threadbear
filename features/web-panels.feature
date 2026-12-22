Feature: Web pages in a thread's panels
  As someone whose project has a dev server or a dashboard
  I want its page beside the thread, kept as I left it, with its links to
  other sites opening outside it
  So I can look at it without leaving the thread

  # The pages are little sites the steps serve on this machine
  # (support/web-pages.ts). The
  # GPUI app needs its web runtime for them: @web-runtime scenarios are
  # skipped without TB_WEB_RUNTIME_ARCHIVE (support/web-runtime.ts), which
  # GitHub's Mac has (desktop.yml).

  Background:
    Given the app is connected to a runner with the demo threads

  @panel.web @web-runtime @web-sandbox
  Scenario: A packaged Mac app isolates the renderer and still accepts page comments
    When I open the thread "Morning brief"
    And a reply linking "the page" to the page server streams in
    And I choose "Open in Panel" from the menu of the link "the page"
    Then the Browser panel shows the page "Panel home"
    And Chromium renderers cannot read a file outside the app
    When I press the browser control "Mark an element for this thread"
    And I select the first link on the live browser page
    And I enter the page comment "Keep the renderer isolated"
    And I press the browser control "Attach to this thread's draft"
    Then my draft includes the page comment text "Keep the renderer isolated"
    And my draft contains a page comment about "Element: <a>" with a picture

  @panel.web @web-runtime
  Scenario: Open in Panel on a reply link loads the page beside the thread
    Given the web runtime is installed
    When I open the thread "Morning brief"
    And a reply linking "the page" to the page server streams in
    And I choose "Open in Panel" from the menu of the link "the page"
    Then the Browser panel shows the page "Panel home"
    And nothing was opened in another app

  @panel.web @web-runtime
  Scenario: Open in Panel on a pinned link loads the page beside the thread
    Given the web runtime is installed
    When I open the thread "Morning brief"
    And the agent pins the page server as "the page"
    And I choose "Open in Panel" from the menu of the highlight "the page"
    Then the Browser panel shows the page "Panel home"
    And nothing was opened in another app

  @panel.web @web-runtime
  Scenario: An agent can show a pinned page beside the thread
    Given the web runtime is installed
    When I open the thread "Morning brief"
    And a reply linking "the page" to the page server streams in
    And I pick "Open in Panel" under Default in the menu of the link "the page"
    And I'm looking at the app
    And the agent pins and shows the page server as "the page"
    Then the Browser panel shows the page "Panel home"
    And nothing was opened in another app

  @panel.web @rich.webmenu
  Scenario: An agent showing a pin respects the external default
    When I open the thread "Morning brief"
    And I'm looking at the app
    And the agent pins and shows the page server as "the page"
    Then the page server was opened outside the app

  @panel.web @web-runtime @browser.comment
  Scenario: Marking a link keeps it unclicked and adds a picture to the draft
    Given the web runtime is installed
    When I open the thread "Morning brief"
    And a reply linking "the page" to the page server streams in
    And I choose "Open in Panel" from the menu of the link "the page"
    Then the Browser panel shows the page "Panel home"
    When I press the browser control "Mark an element for this thread"
    And I select the first link on the live browser page
    And I enter the page comment "リンクの色を変えてください"
    And I confirm the page comment with Enter
    Then my draft includes the page comment text "リンクの色を変えてください"
    And no page selection is in progress
    And my draft contains a page comment about "Element: <a>" with a picture
    And the Browser panel shows the page "Panel home"
    And nothing was opened in another app

  @panel.web @web-runtime @browser.comment
  Scenario: A selected region adds to the draft only when confirmed
    Given the web runtime is installed
    When I open the thread "Morning brief"
    And a reply linking "the page" to the page server streams in
    And I choose "Open in Panel" from the menu of the link "the page"
    Then the Browser panel shows the page "Panel home"
    When I press the browser control "Mark a region for this thread"
    And I draw a box on the live browser page
    And I press the browser control "Attach to this thread's draft"
    Then my draft contains a page comment about "Selected region" with a picture
    When I open the thread "Add dark mode to the dashboard"
    Then my draft has no page comment
    When the app is quit and opened again
    And I open the thread "Morning brief"
    Then my draft contains a page comment about "Selected region" with a picture

  @panel.web @web-runtime @browser.comment
  Scenario: A comment keeps its crop through selection changes and can omit only the picture
    Given the web runtime is installed
    When I open the thread "Morning brief"
    And a reply linking "the page" to the page server streams in
    And I choose "Open in Panel" from the menu of the link "the page"
    Then the Browser panel shows the page "Panel home"
    And I remember the colored button as Chromium paints it
    When I press the browser control "Mark an element for this thread"
    And I select the first link on the live browser page
    And I enter the page comment "このボタンを青に"
    And I select the colored button after scrolling
    And I resize the window with a browser element selected
    And I press the browser control "Attach to this thread's draft"
    Then my draft includes the page comment text "このボタンを青に"
    When I open the page comment chip
    Then the attached crop contains the selected button
    When I remove the page comment picture
    Then my page comment describes a button without a picture
    And my draft includes the page comment text "このボタンを青に"
    And the page's colored button was never activated

  @panel.web @web-runtime @browser.comment
  Scenario: The comment follows the selected element without moving the page
    Given the web runtime is installed
    When I open the thread "Morning brief"
    And a reply linking "the page" to the page server streams in
    And I choose "Open in Panel" from the menu of the link "the page"
    Then the Browser panel shows the page "Panel home"
    And I remember the browser page viewport
    When I press the browser control "Mark an element for this thread"
    Then the browser page stays visible across shell redraws
    When I select the colored button after scrolling
    Then the comment editor sits beside the selected element
    And the browser page stays visible across shell redraws
    And the browser page keeps its viewport
    When I click the comment field through AppKit
    And I enter the page comment "このボタンを青に"
    And I scroll the page without choosing another element
    Then the comment editor sits beside the selected element
    And the page comment still says "このボタンを青に"
    When I resize the window with a browser element selected
    Then the comment editor sits beside the selected element
    And the page comment still says "このボタンを青に"

  @panel.web @web-runtime @browser.comment
  Scenario: Switching threads discards a comment that was not confirmed
    Given the web runtime is installed
    When I open the thread "Morning brief"
    And a reply linking "the page" to the page server streams in
    And I choose "Open in Panel" from the menu of the link "the page"
    Then the Browser panel shows the page "Panel home"
    When I press the browser control "Mark an element for this thread"
    And I select the first link on the live browser page
    And I enter the page comment "Discard this draft"
    And I open the thread "Add dark mode to the dashboard"
    Then my draft has no page comment
    When I open the thread "Morning brief"
    Then my draft has no page comment
    And no page selection is in progress

  @panel.web @web-runtime @browser.comment
  Scenario: Confirming adds one comment between the words already in the draft
    Given the web runtime is installed
    When I open the thread "Morning brief"
    And a reply linking "the page" to the page server streams in
    And I choose "Open in Panel" from the menu of the link "the page"
    Then the Browser panel shows the page "Panel home"
    When I put the chat cursor between "前" and "後"
    And I press the browser control "Mark an element for this thread"
    And I select the first link on the live browser page
    And I enter the page comment "本文内の注釈"
    And I confirm the page comment with Enter
    Then one page comment chip appears between "前" and "後"
    And no page selection is in progress
    And the page comment has not sent a message
    When I delete the page comment chip
    Then my draft has no page comment
    When I undo removing the page comment chip
    Then one page comment chip appears between "前" and "後"
    When the app is quit and opened again
    And I open the thread "Morning brief"
    Then one page comment chip appears between "前" and "後"
    When I open the page comment chip
    Then the page comment detail says "本文内の注釈" and has a picture
    When I send the chat composer
    Then the sent page comment contains "本文内の注釈" and its picture
    When I open the sent page comment chip "本文内の注釈"
    Then I can open the original crop from the sent page comment

  @panel.web @web-runtime @browser.comment
  Scenario: The comment stays in its original draft when importing the crop fails
    Given the web runtime is installed
    When I open the thread "Morning brief"
    And a reply linking "the page" to the page server streams in
    And I choose "Open in Panel" from the menu of the link "the page"
    Then the Browser panel shows the page "Panel home"
    When the runner refuses the next page comment picture
    And I press the browser control "Mark an element for this thread"
    And I select the colored button after scrolling
    And I enter the page comment "このボタンを青に"
    And I press the browser control "Attach to this thread's draft"
    Then my draft includes the page comment text "このボタンを青に"
    And my page comment describes a button without a picture
    And the page comment has not sent a message

  @panel.web @web-runtime @browser.comment
  Scenario: Attach belongs to the original thread even while its picture imports
    Given the web runtime is installed
    When I open the thread "Morning brief"
    And a reply linking "the page" to the page server streams in
    And I choose "Open in Panel" from the menu of the link "the page"
    Then the Browser panel shows the page "Panel home"
    When the runner takes a moment to import the page comment picture
    And I press the browser control "Mark an element for this thread"
    And I select the first link on the live browser page
    And I enter the page comment "漢字"
    And I confirm and send the page comment with Command-Enter
    And I open the thread "Add dark mode to the dashboard"
    Then my draft has no page comment
    When I open the thread "Morning brief"
    Then my draft includes the page comment text "漢字"
    And the page comment has not sent a message

  @panel.web @web-runtime @browser.comment
  Scenario Outline: <modifier>-Enter sends the annotation and the existing draft once
    Given the web runtime is installed
    When I open the thread "Morning brief"
    And a reply linking "the page" to the page server streams in
    And I choose "Open in Panel" from the menu of the link "the page"
    Then the Browser panel shows the page "Panel home"
    When I put the chat cursor between "既存の" and "本文"
    And I press the browser control "Mark an element for this thread"
    And I select the first link on the live browser page
    And I enter the page comment "直接送信"
    And I add a line to the page comment
    Then the page comment field has a new line
    And the page comment has not sent a message
    When I confirm and send the page comment with <modifier>-Enter
    Then the sent page comment contains "直接送信" and its picture

    Examples:
      | modifier |
      | Command  |
      | Control  |

  @panel.web @web-runtime @browser.comment
  Scenario: Closing the Browser pane cancels the pending send but keeps the comment
    Given the web runtime is installed
    When I open the thread "Morning brief"
    And a reply linking "the page" to the page server streams in
    And I choose "Open in Panel" from the menu of the link "the page"
    Then the Browser panel shows the page "Panel home"
    When the runner takes a moment to import the page comment picture
    And I press the browser control "Mark an element for this thread"
    And I select the first link on the live browser page
    And I enter the page comment "パネルを閉じても残る"
    And I confirm and send the page comment with Command-Enter
    And I choose "Hide Panels" from the menu bar
    Then my draft includes the page comment text "パネルを閉じても残る"
    And no page selection is in progress
    And the page comment has not sent a message

  @panel.web @web-runtime @browser.comment
  Scenario: A confirmed comment remains in its draft if the app quits during its picture import
    Given the web runtime is installed
    When I open the thread "Morning brief"
    And a reply linking "the page" to the page server streams in
    And I choose "Open in Panel" from the menu of the link "the page"
    Then the Browser panel shows the page "Panel home"
    When the runner takes a moment to import the page comment picture
    And I press the browser control "Mark an element for this thread"
    And I select the first link on the live browser page
    And I enter the page comment "確定時に保存"
    And I confirm the page comment with Enter
    Then the page comment is still attaching
    When the app is quit and opened again
    And I open the thread "Morning brief"
    Then my draft includes the page comment text "確定時に保存"
    And the page comment has not sent a message

  @panel.web @web-runtime @browser.comment
  Scenario: Changing a card answer while a crop imports cancels the pending send
    Given the web runtime is installed
    When I open the thread "Morning brief"
    And a reply links to the page server and asks for a decision
    And I choose "Open in Panel" from the menu of the link "the page"
    Then the Browser panel shows the page "Panel home"
    And the card in the composer says "Needs you"
    When the runner takes a moment to import the page comment picture
    And I press the browser control "Mark an element for this thread"
    And I select the first link on the live browser page
    And I enter the page comment "回答を変えても下書きに残す"
    And I confirm and send the page comment with Command-Enter
    Then the page comment is still attaching
    When I pick answer 1 of ask 1 on the card
    And I pick answer 1 of ask 1 on the card
    Then my draft includes the page comment text "回答を変えても下書きに残す"
    And the page comment has not sent a message

  @panel.web
  Scenario: The globe is available without BrowserBear
    When I open the thread "Morning brief"
    And I click the right rail's Browser button
    Then the dock has the "browser" panel

  @panel.web @web-runtime
  Scenario: A url panel shows its page, and keeps it between visits
    Given the web runtime is installed
    When I open the thread "Add dark mode to the dashboard"
    And the thread's url panel shows the page server
    And I show the "mock.page" section of the pane
    Then the panel shows the page "Panel home"
    When I show the "threadbear.highlights" section of the pane
    Then the panel's page is out of sight and its sound is off
    When I show the "mock.page" section of the pane
    Then the panel shows the page "Panel home" without loading it again

  # The page is a native view GPUI can't draw over, so a menu reaching it
  # hides it. The tab's own right-click menu is the dock's, which the app
  # doesn't place itself: on 13 Nov it came up behind the page.
  @panel.web @web-runtime
  Scenario: A panel's right-click menu comes up over its page, not behind it
    Given the web runtime is installed
    When I open the thread "Add dark mode to the dashboard"
    And the thread's url panel shows the page server
    And I show the "mock.page" section of the pane
    Then the panel shows the page "Panel home"
    When I right-click the panel's tab bar
    Then the panel's page is out of sight under the menu
    When I press Escape
    Then the panel shows the page "Panel home"

  @panel.web @tour.intros @web-runtime
  Scenario: A page's intro card comes up over the panel's page, not behind it
    Given the web runtime is installed
    And the pages' intros are on
    When I open the thread "Add dark mode to the dashboard"
    And the thread's url panel shows the page server
    And I show the "mock.page" section of the pane
    Then the panel shows the page "Panel home"
    When I switch to the Scheduled view
    Then the tour shows "Scheduled" as a single card
    And the panel's page is out of sight under the card
    When I go on in the tour
    Then the panel shows the page "Panel home"

  # Chromium sizes the layer it draws a page in by adding each change of the
  # view's size to what it had, so half points left over built up: on 16 Nov
  # Mike's YouTube panel was drawn 12 points or more above where its clicks
  # went, after a morning of panels moving. It shows on a Retina screen, where
  # half points are pixels: there, 25 resizes left it 9.5 points out before
  # the fix. On a 1x screen (Tinker Desk's) it passes either way.
  @panel.web @web-runtime
  Scenario: A panel's page is drawn where its clicks land, however often its panel moves
    Given the web runtime is installed
    When I open the thread "Add dark mode to the dashboard"
    And the thread's url panel shows the page server
    And I show the "mock.page" section of the pane
    Then the panel shows the page "Panel home"
    When the panel is moved across the top of the window and the window resized 25 times
    Then the panel's page is drawn the size of its view

  @panel.web @panel.bar @web-runtime
  Scenario: A link to another site opens in the browser, and the panel keeps its page
    Given the web runtime is installed
    When I open the thread "Add dark mode to the dashboard"
    And the thread's url panel shows the page server
    And I show the "mock.page" section of the pane
    Then the panel shows the page "Panel home"
    And the panel's bar has no "Back"
    When I click the panel page's link "#other"
    Then the link to the other site opened in the browser
    And the panel shows the page "Panel home"
    When I click the panel page's link "#next"
    Then the panel shows the page "Second page"
    And the panel's bar has "Back"
    When I press the control "Back"
    Then the panel shows the page "Panel home"

  # Option C of the 2 Dec mockups: pins on the live page, each naming the
  # element under it, sent to the box with a picture of the page.
  @panel.web @panel.bar @web-runtime
  Scenario: Notes pinned on a panel's page go to the message box with a picture of it
    Given the web runtime is installed
    When I open the thread "Add dark mode to the dashboard"
    And the thread's url panel shows the page server
    And I show the "mock.page" section of the pane
    Then the panel shows the page "Panel home"
    When I press the control "Pin notes on the page for the agent"
    And I pin the note "Make this bigger" on the panel page's "#next"
    And I press the control "Send these notes to the message box"
    Then the message box has a picture and '1. ' and 'pages": Make this bigger'
    And the panel's bar has "Pin notes on the page for the agent"

  # Mike, 3 Dec: tell the agent which Storybook story he's on. A chip over
  # the box names it and goes with the next message; × takes it off, and
  # either way it's back only when the panel moves to another story.
  @panel.web @web-runtime
  Scenario: The Storybook story beside the thread goes with my message, as a chip I can take off
    Given the web runtime is installed
    When I open the thread "Add dark mode to the dashboard"
    And the thread's url panel shows the page server
    And I show the "mock.page" section of the pane
    Then the panel shows the page "Panel home"
    And the box shows no story chip
    When the panel's page goes to the Storybook story "screens-order--ready" called "Screens / Order - Ready"
    Then the box shows the story chip "Screens / Order - Ready"
    When I send "Make it warmer"
    Then my last message says 'Make it warmer (Looking at the Storybook story "Screens / Order - Ready": ' and '/?path=/story/screens-order--ready)'
    And the box shows no story chip
    When the panel's page goes to the Storybook story "screens-order--shipped" called "Screens / Order - Shipped"
    Then the box shows the story chip "Screens / Order - Shipped"
    When I press the control "Don't tell the agent about this story"
    Then the box shows no story chip

  # Mike, 3 Dec: a link in a reply to a Storybook story beside the thread
  # opened Chrome. A link to a web panel's own site opens in that panel, and
  # ⌘-click still takes it to the browser.
  @panel.web @web-runtime
  Scenario: A link in a reply to the panel's own site opens in the panel, and ⌘-click in the browser
    Given the web runtime is installed
    When I open the thread "Add dark mode to the dashboard"
    And the thread's url panel shows the page server
    And I click a link in the agent's reply to the panel's page "/second"
    Then the panel shows the page "Second page"
    When I ⌘-click a link in the agent's reply to the panel's page "/second"
    Then the panel's page "/second" opened in the browser

  @panel.web @web-runtime
  Scenario: A new window on the panel's own site opens in the panel, and one to another site outside it
    Given the web runtime is installed
    When I open the thread "Add dark mode to the dashboard"
    And the thread's url panel shows the page server
    And I show the "mock.page" section of the pane
    Then the panel shows the page "Panel home"
    When I click the panel page's link "#other-window"
    Then the link to the other site opened in the browser
    When I click the panel page's link "#next-window"
    Then the panel shows the page "Second page"

  # Only a person's click sends a page to the browser or opens a new window,
  # and at most one a second (Codex review, 11 Nov: a script could open a
  # browser tab a second).
  @panel.web @web-runtime
  Scenario: A page's own scripts can't open windows, in the browser or the panel
    Given the web runtime is installed
    When I open the thread "Add dark mode to the dashboard"
    And the thread's url panel shows the page server
    And I show the "mock.page" section of the pane
    Then the panel shows the page "Panel home"
    When the panel's page opens a window to the other site by itself
    And the panel's page opens a window on its own site by itself
    Then nothing was opened in the browser
    And the panel shows the page "Panel home"

  # A click a few seconds later is a new one, so it opens the page again,
  # well before the first click's activation would have run out.
  @panel.web @web-runtime
  Scenario: Two clicks in a moment on a link to another site open it once, and another click opens it again
    Given the web runtime is installed
    When I open the thread "Add dark mode to the dashboard"
    And the thread's url panel shows the page server
    And I show the "mock.page" section of the pane
    Then the panel shows the page "Panel home"
    When I click the panel page's link "#other-window" twice in a moment
    Then the link to the other site opened in the browser once
    When I click the panel page's link "#other-window"
    Then the link to the other site opened in the browser twice

  # A click's gesture lasts a few seconds, so a click handler that keeps
  # going, or the timers it sets, could send a page out every second, past
  # the one-a-second gate. Codex found that in the Swift app (PanelLinksTests
  # has its test). In the GPUI app a link uses the click up in Chromium, and
  # after any page goes out the next needs a new click or key anyway.
  @panel.web @web-runtime
  Scenario: One click sends one page out, however long its handler keeps going
    Given the web runtime is installed
    When I open the thread "Add dark mode to the dashboard"
    And the thread's url panel shows the page server
    And I show the "mock.page" section of the pane
    Then the panel shows the page "Panel home"
    When I click the panel page's button "#many"
    Then only the first of them went to the browser
    # Its last try, a timer's change of location, did run: with no click
    # behind it, it loads in a patch's panel, as a sign-in's would.
    And the panel shows the page "Video"

  # A new window first is another matter: Chromium uses up a click's
  # activation for a window only when it makes one, and a panel makes
  # none, so the page could still have it for the next tries.
  @panel.web @web-runtime
  Scenario: One click sends one page out when a new window comes first
    Given the web runtime is installed
    When I open the thread "Add dark mode to the dashboard"
    And the thread's url panel shows the page server
    And I show the "mock.page" section of the pane
    Then the panel shows the page "Panel home"
    When I click the panel page's button "#many-windows"
    Then only the first of them went to the browser
    And the panel shows the page "Tried them all"

  # Waiting the click's activation out isn't a new click either: a page can
  # hold a navigation back, still carrying the click, for as long as it
  # likes.
  @panel.web @web-runtime
  Scenario: One click sends one page out when the page holds a link back
    Given the web runtime is installed
    When I open the thread "Add dark mode to the dashboard"
    And the thread's url panel shows the page server
    And I show the "mock.page" section of the pane
    Then the panel shows the page "Panel home"
    When I click the panel page's button "#late-link"
    Then only the first of them went to the browser
    And the panel shows the page "Panel home"

  # Only web addresses load in a panel: a file from this Mac or a page made
  # of data doesn't, by a link in a new window or dropped from the Finder.
  @panel.web @web-runtime
  Scenario: A file, or a page made of data, never loads in a panel
    Given the web runtime is installed
    When I open the thread "Add dark mode to the dashboard"
    And the thread's url panel shows the page server
    And I show the "mock.page" section of the pane
    Then the panel shows the page "Panel home"
    When I click the panel page's link "#file-window"
    And I click the panel page's link "#data-window"
    And I drop a file from the Finder on the panel's page
    Then nothing was opened in the browser
    And the panel shows the page "Panel home"

  @panel.convex @web-runtime
  Scenario: The dashboard's own scripts can't take it, or the browser, anywhere
    Given the web runtime is installed
    When I open the thread "Add dark mode to the dashboard"
    And the thread has the Convex panel, with a deploy key
    And I show the "convex.dashboard" section of the pane
    Then the panel shows the page "Credentials for happy-otter-123 with a key"
    When the panel's page sends itself to the other site by itself
    And the panel's page opens a window to the other site by itself
    And the panel's page clicks its own link "#docs" by itself
    Then nothing was opened in the browser
    And the panel shows the page "Credentials for happy-otter-123 with a key"

  # The app's own key bindings see ⌘A first; with the page holding the
  # keyboard it's the page's Select All, as the Swift app's Edit menu sends it.
  @panel.web @web-runtime
  Scenario: ⌘A in a page that has the keyboard selects the page's own text
    Given the web runtime is installed
    When I open the thread "Add dark mode to the dashboard"
    And the thread's url panel shows the page server
    And I show the "mock.page" section of the pane
    Then the panel shows the page "Panel home"
    When the panel's page has the keyboard
    And I press ⌘A
    Then the page's own text is selected

  # GPUI draws its caret where its own focus is, but AppKit gives letters to
  # whichever view has the window's keyboard, and GPUI's view never took it
  # back from a page's. ⌘V reaches GPUI anyway, so a dictated paste landed in
  # the new-thread box and every letter after it beeped (Mike, 12 Nov). The
  # letters are typed through AppKit, as a person's are.
  @panel.web @web-runtime
  Scenario: After a page had the keyboard, letters go to the new-thread box ⌘N opens
    Given the web runtime is installed
    When I open the thread "Add dark mode to the dashboard"
    And the thread's url panel shows the page server
    And I show the "mock.page" section of the pane
    Then the panel shows the page "Panel home"
    When the panel's page has the keyboard
    And I press Command-N
    And I type "hello" on the keyboard
    Then the composer says "hello"
    And the app has the keyboard

  @panel.web @web-runtime
  Scenario: A page with the keyboard put out of sight gives it back to the thread's box
    Given the web runtime is installed
    When I open the thread "Add dark mode to the dashboard"
    And the thread's url panel shows the page server
    And I show the "mock.page" section of the pane
    Then the panel shows the page "Panel home"
    When the panel's page has the keyboard
    And I show the "threadbear.highlights" section of the pane
    And I type "hello" on the keyboard
    Then the composer says "hello"
    And the app has the keyboard

  # A drop focuses the box that already had GPUI's focus, and has no click
  # in the app: the request itself hands the keyboard over.
  @panel.web @web-runtime
  Scenario: A picture dropped on the thread's box while a page had the keyboard gives the box the letters
    Given the web runtime is installed
    When I open the thread "Add dark mode to the dashboard"
    And the thread's url panel shows the page server
    And I show the "mock.page" section of the pane
    Then the panel shows the page "Panel home"
    When a box in the panel's page has the keyboard
    And I drop the picture on the transcript
    Then the composer holds 1 picture
    When I type "hello" on the keyboard
    Then the composer says "[Picture 1] hello"
    And the app has the keyboard

  # The app asked for the title field first, then the page was clicked:
  # the page is the newer of the two, so it keeps the keyboard.
  @panel.web @web-runtime
  Scenario: A page clicked after the app focused something keeps the keyboard
    Given the web runtime is installed
    When I open the thread "Add dark mode to the dashboard"
    And the thread's url panel shows the page server
    And I show the "mock.page" section of the pane
    Then the panel shows the page "Panel home"
    When I start renaming the open thread
    And a box in the panel's page has the keyboard
    And I type "hello" on the keyboard
    Then the box in the panel's page says "hello"

  @panel.bar @web-runtime
  Scenario: Reload goes back to the panel's own page, and Open in browser opens it
    Given the web runtime is installed
    When I open the thread "Add dark mode to the dashboard"
    And the thread's url panel shows the page server
    And I show the "mock.page" section of the pane
    Then the panel shows the page "Panel home"
    When I click the panel page's link "#next"
    Then the panel shows the page "Second page"
    When I press the control "Reload the panel's own page"
    Then the panel shows the page "Panel home"
    When I press the control "Open in browser"
    Then the page server's page opened in the browser

  # show_panel's reload: an agent that just changed its page puts the new
  # version in front of Mike, from the panel's own address, wherever its
  # links had taken it. The Swift app does it too, but its web views can't
  # be read from a script.
  @panel.web @panel.requests @web-runtime
  Scenario: An agent's show_panel with reload brings the panel up on its own page again
    Given the web runtime is installed
    When I open the thread "Add dark mode to the dashboard"
    And I'm looking at the app
    And the thread's url panel shows the page server
    And I show the "mock.page" section of the pane
    Then the panel shows the page "Panel home"
    When I click the panel page's link "#next"
    Then the panel shows the page "Second page"
    When I show the "threadbear.highlights" section of the pane
    And the agent asks to show the "mock.page" panel, reloaded
    Then the runner heard the panel was shown
    And the panel shows the page "Panel home"

  # The Swift app has WebKit, so it never asks.
  @panel.web @web-prompt
  Scenario: Without the web runtime a url panel asks for it, and still opens in the browser
    When I open the thread "Add dark mode to the dashboard"
    And the thread's url panel shows the page server
    And I show the "mock.page" section of the pane
    Then the panel asks to install the web runtime
    When I say Not now to the web runtime
    Then the panel says "This page shows here once the web runtime is installed (Settings > Advanced)."
    When I press the control "Open in browser"
    Then the page server's page opened in the browser

  @panel.convex @web-runtime
  Scenario: The Convex panel says what the runner couldn't do
    Given the web runtime is installed
    When I open the thread "Add dark mode to the dashboard"
    And the thread has the Convex panel
    And I show the "convex.dashboard" section of the pane
    Then the Convex panel is for the project "walkies", showing "Development · happy-otter-123"
    And the Convex panel's menu offers "Development · happy-otter-123 | Production · busy-bear-456"
    And the Convex panel says what the runner said: "The demo runner has no Convex deploy keys."

  @panel.convex @panel.bar @web-runtime
  Scenario: The dashboard gets its deployment's key, a new one when asked, and its links open outside it
    Given the web runtime is installed
    When I open the thread "Add dark mode to the dashboard"
    And the thread has the Convex panel, with a deploy key
    And I show the "convex.dashboard" section of the pane
    Then the panel shows the page "Credentials for happy-otter-123 with a key"
    When I choose the deployment "busy-bear-456" in the Convex panel
    Then the panel shows the page "Credentials for busy-bear-456 with a key"
    When I press the control "Make a new deploy key for busy-bear-456, if the old one was revoked"
    Then the runner was asked for a new deploy key for "busy-bear-456"
    And the panel shows the page "Credentials for busy-bear-456 with a key"
    When I click the panel page's link "#docs"
    Then Convex's docs opened in the browser, not in the panel
    And the panel shows the page "Credentials for busy-bear-456 with a key"
    When I press the control "Open busy-bear-456 in browser"
    Then "https://dashboard.convex.dev/d/busy-bear-456" opened in the browser

  # Mike's Threadbear folder was on a local deployment (11 Dec 2026): the
  # panel loaded Convex's own dashboard, whose sign-in went to Chrome and
  # failed there.
  @panel.convex @web-runtime
  Scenario: A project on a local deployment gets its dashboard with a key too, beside its cloud ones
    Given the web runtime is installed
    When I open the thread "Add dark mode to the dashboard"
    And the thread has the Convex panel for a local deployment, with a deploy key
    And I show the "convex.dashboard" section of the pane
    Then the Convex panel is for the project "walkies", showing "Local · local-alex-walkies"
    And the Convex panel's menu offers "Local · local-alex-walkies | Development · happy-otter-123 | Production · busy-bear-456"
    And the panel shows the page "Credentials for local-alex-walkies with a key"
    And the panel's page may reach this Mac
    # Its key is the Convex CLI's own, so there's none to make; Reload asks
    # the runner again, which looks at whether it's still running.
    And the panel's bar has no "Make a new deploy key for local-alex-walkies, if the old one was revoked"
    When I press the control "Reload panel"
    Then the runner was asked for a new deploy key for "local-alex-walkies"
    And the panel shows the page "Credentials for local-alex-walkies with a key"
    When I choose the deployment "happy-otter-123" in the Convex panel
    Then the panel shows the page "Credentials for happy-otter-123 with a key"
    And the panel's page can't reach this Mac

  @panel.convex @web-runtime
  Scenario: Signed out of Convex, the panel signs the runner in and then shows the dashboard
    Given the web runtime is installed
    When I open the thread "Add dark mode to the dashboard"
    And the thread has the Convex panel, signed out of Convex
    And I show the "convex.dashboard" section of the pane
    Then the Convex panel offers to sign in to Convex
    When I press the control "Sign the runner's Convex CLI in, in your browser"
    Then Convex's sign-in page opened in the browser
    And the Convex panel waits for the sign-in with the code "MOCK-1234"
    And the panel shows the page "Credentials for happy-otter-123 with a key"

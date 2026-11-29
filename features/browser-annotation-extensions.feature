Feature: Page annotation extensions
  As someone marking several parts of a live page
  I want to group targets and draw on the page before adding one comment
  So the thread gets one reviewable note, and the site never sees my draft

  Background:
    Given the app is connected to a runner with the demo threads

  @panel.web @web-runtime @swift-pending @browser.comment
  Scenario: A grouped drawing is attached with one confirmation
    Given the web runtime is installed
    When I open the thread "Morning brief"
    And a reply linking "the page" to the page server streams in
    And I choose "Open in Panel" from the menu of the link "the page"
    Then the Browser panel shows the page "Panel home"
    When I press the browser control "Mark an element for this thread"
    And I switch the live page annotation to group
    And I mark a box around two page elements on the live browser page
    Then the live page annotation targets "Multiple targets"
    When I switch the live page annotation to draw
    And I draw a line across the live browser page
    Then the live page annotation has 1 drawing
    When I click the comment field through AppKit
    And I enter the page comment "グループを青に"
    And I confirm the page comment with Enter
    Then my draft includes the page comment text "グループを青に"
    And my draft contains a page comment about "Multiple targets" with a picture
    And my draft has one page comment
    And no page selection is in progress

  @panel.web @web-runtime @swift-pending @browser.comment
  Scenario: Page text is typed in the app and only added when confirmed
    Given the web runtime is installed
    When I open the thread "Morning brief"
    And a reply linking "the page" to the page server streams in
    And I choose "Open in Panel" from the menu of the link "the page"
    Then the Browser panel shows the page "Panel home"
    When I press the browser control "Mark an element for this thread"
    And I select the first page link at its reported point
    And I enter the page comment "文字を足す"
    When I switch the live page annotation to text
    And I click a text spot on the live browser page
    Then the page note asks for text in the app
    When I type the page text "ここを直す"
    Then the page cannot read the page text "ここを直す"
    When I add the typed page text
    Then the live page annotation has 1 drawing
    And the page note is not waiting for text
    When I confirm the page comment with Enter
    Then my draft includes the page comment text "文字を足す"
    And my draft contains a page comment about "Multiple targets" with a picture
    And my draft has one page comment

  @panel.web @web-runtime @swift-pending @browser.comment
  Scenario: Escape cancels waiting page text and keeps the draft comment
    Given the web runtime is installed
    When I open the thread "Morning brief"
    And a reply linking "the page" to the page server streams in
    And I choose "Open in Panel" from the menu of the link "the page"
    Then the Browser panel shows the page "Panel home"
    When I press the browser control "Mark an element for this thread"
    And I select the first page link at its reported point
    And I enter the page comment "残す本文"
    When I switch the live page annotation to text
    And I click a text spot on the live browser page
    Then the page note asks for text in the app
    When I type the page text "秘密の下書き"
    Then the page cannot read the page text "秘密の下書き"
    When I press Escape while the page text waits
    Then the page note is not waiting for text
    And the live page annotation has no drawings
    And the page comment still says "残す本文"

  @panel.web @web-runtime @swift-pending @browser.comment
  Scenario: A selected button's note controls stay usable after a resize
    Given the web runtime is installed
    When I open the thread "Morning brief"
    And a reply linking "the page" to the page server streams in
    And I choose "Open in Panel" from the menu of the link "the page"
    Then the Browser panel shows the page "Panel home"
    When I press the browser control "Mark an element for this thread"
    And I select the colored button after scrolling
    And I resize the window with a browser element selected
    Then the comment editor sits beside the selected element
    When I click the comment field through AppKit
    And I enter the page comment "広い画面でも使える"
    And I confirm the page comment with Enter
    Then my draft includes the page comment text "広い画面でも使える"
    And my draft contains a page comment about "Element: <button>" with a picture
    And my draft has one page comment

  @panel.web @web-runtime @swift-pending @browser.comment
  Scenario: A grouped page comment stays in its thread's draft across a relaunch
    Given the web runtime is installed
    When I open the thread "Morning brief"
    And a reply linking "the page" to the page server streams in
    And I choose "Open in Panel" from the menu of the link "the page"
    Then the Browser panel shows the page "Panel home"
    When I press the browser control "Mark an element for this thread"
    And I switch the live page annotation to group
    And I mark a box around two page elements on the live browser page
    And I switch the live page annotation to draw
    And I draw a line across the live browser page
    When I click the comment field through AppKit
    And I enter the page comment "まとめて直して"
    And I confirm the page comment with Enter
    Then my draft includes the page comment text "まとめて直して"
    And my draft contains a page comment about "Multiple targets" with a picture
    When I open the thread "Add dark mode to the dashboard"
    Then my draft has no page comment
    When the app is quit and opened again
    And I open the thread "Morning brief"
    Then my draft contains a page comment about "Multiple targets" with a picture

  @panel.web @web-runtime @swift-pending @browser.comment
  Scenario: Removing a grouped page comment can be undone
    Given the web runtime is installed
    When I open the thread "Morning brief"
    And a reply linking "the page" to the page server streams in
    And I choose "Open in Panel" from the menu of the link "the page"
    Then the Browser panel shows the page "Panel home"
    When I press the browser control "Mark an element for this thread"
    And I switch the live page annotation to group
    And I mark a box around two page elements on the live browser page
    And I click the comment field through AppKit
    And I enter the page comment "あとで戻す"
    And I confirm the page comment with Enter
    Then my draft contains a page comment about "Multiple targets" with a picture
    When I delete the page comment chip
    Then my draft has no page comment
    When I undo removing the page comment chip
    Then my draft contains a page comment about "Multiple targets" with a picture

  @panel.web @web-runtime @swift-pending @browser.comment
  Scenario: Drawing undo and redo stay in the page
    Given the web runtime is installed
    When I open the thread "Morning brief"
    And a reply linking "the page" to the page server streams in
    And I choose "Open in Panel" from the menu of the link "the page"
    Then the Browser panel shows the page "Panel home"
    When I press the browser control "Mark an element for this thread"
    And I switch the live page annotation to draw
    And I draw a line across the live browser page
    And I undo the last page drawing
    Then the live page annotation has no drawings
    When I redo the last page drawing
    Then the live page annotation has 1 drawing

  @panel.web @web-runtime @swift-pending @browser.comment
  Scenario: A saved drawing survives its draft and is never replayed
    Given the web runtime is installed
    When I open the thread "Morning brief"
    And a reply linking "the page" to the page server streams in
    And I choose "Open in Panel" from the menu of the link "the page"
    Then the Browser panel shows the page "Panel home"
    When I press the browser control "Mark an element for this thread"
    And I switch the live page annotation to draw
    And I draw a line across the live browser page
    When I click the comment field through AppKit
    And I enter the page comment "線を残す"
    And I confirm the page comment with Enter
    Then my draft contains a page comment about "Drawing" with a picture
    And the saved page comment has 1 drawing
    When the app is quit and opened again
    And I open the thread "Morning brief"
    Then my draft contains a page comment about "Drawing" with a picture
    And the saved page comment has 1 drawing
    And no page selection is in progress

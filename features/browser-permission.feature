Feature: Browser permission callback decisions
  As someone using the Browser pane beside a thread
  I want a page's permission request to become one explicit decision
  So a callback is settled only for the page, document, profile and origin that asked

  Background:
    Given the app is connected to a runner with the demo threads
    And the web runtime is installed

  # The notification request is CEF's ordinary permission-prompt callback. It
  # needs no camera, microphone or OS prompt. Pending until the signed CEF
  # fixture verifies the bar against the installed app.
  @browser.permission @panel.web @web-runtime @swift-pending @gpui-pending
  Scenario: A selected isolated Browser page's notification callback is answered once
    Given the Browser has an isolated temporary page open in this thread
    When the isolated Browser page asks for notification permission
    Then the Browser permission bar asks to send notifications
    When I allow the Browser permission from its bar
    Then the Browser permission callback resolved "granted"

  @browser.permission @panel.web @web-runtime @swift-pending @gpui-pending
  Scenario: Navigation denies a pending permission before the new document
    Given the Browser has an isolated temporary page open in this thread
    When the isolated Browser page asks for notification permission
    And I navigate the Browser page to the second page
    Then the Browser permission was denied by navigation or prompt dismissal
    When I try to answer the stale Browser permission
    Then the Browser has no pending permission

  @browser.permission @panel.web @web-runtime @swift-pending @gpui-pending
  Scenario: Choosing another tab denies a pending permission
    Given the Browser has two pages open in this thread
    When the isolated Browser page asks for notification permission
    And I choose the Browser tab "Panel home"
    Then the Browser permission decision reason is "selection"
    And the Browser permission was denied
    When I try to answer the stale Browser permission
    Then the Browser has no pending permission

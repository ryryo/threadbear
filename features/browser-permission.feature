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
  #
  # CEF's temporary and normal Browser contexts are off-the-record; Chromium
  # denies notifications there before the CEF callback (incognito policy).
  # The positive scenarios use a named profile inside the fixture's private home.
  @browser.permission @panel.web @web-runtime @swift-pending @gpui-pending
  Scenario: A selected named profile Browser page's notification callback is answered once
    When I open the conversation "Morning brief" in its Browser
    And I create a named Browser profile "Permission test allow"
    And I load the home fixture site in the selected Browser tab
    And the Browser page asks for notification permission
    Then the Browser permission bar asks to send notifications
    When I allow the Browser permission from its bar
    Then the Browser permission callback resolved "granted"
    When I navigate the Browser page to the second page
    Then the selected Browser site's notification setting is "granted"
    When I create a named Browser profile "Other permission profile"
    And I load the home fixture site in the selected Browser tab
    Then the selected Browser site's notification setting is "default"

  @browser.permission @panel.web @web-runtime @swift-pending @gpui-pending
  Scenario: Navigation denies a pending permission before the new document
    When I open the conversation "Morning brief" in its Browser
    And I create a named Browser profile "Permission test navigation"
    And I load the home fixture site in the selected Browser tab
    And the Browser page asks for notification permission
    And I navigate the Browser page to the second page
    Then the Browser permission was denied by navigation or prompt dismissal
    When I try to answer the stale Browser permission
    Then the Browser has no pending permission
    And the selected Browser site's notification setting is "default"

  @browser.permission @panel.web @web-runtime @swift-pending @gpui-pending
  Scenario: Choosing another tab denies a pending permission
    When I open the conversation "Morning brief" in its Browser
    And I create a named Browser profile "Permission test selection"
    And I load the home fixture site in the selected Browser tab
    When I open a named Browser tab in "Permission test selection"
    And I load the video page of the other fixture in the selected Browser tab
    When the Browser page asks for notification permission
    And I choose the Browser tab "Panel home"
    Then the Browser permission decision reason is "selection"
    And the Browser permission was denied
    When I try to answer the stale Browser permission
    Then the Browser has no pending permission
    When I choose the Browser tab "Video"
    Then the selected Browser site's notification setting is "default"

  @browser.permission @panel.web @web-runtime @swift-pending @gpui-pending
  Scenario: Explicitly blocking notification permission is kept only for the site
    When I open the conversation "Morning brief" in its Browser
    And I create a named Browser profile "Permission test block"
    And I load the home fixture site in the selected Browser tab
    And the Browser page asks for notification permission
    And I block the Browser permission from its bar
    Then the Browser permission callback resolved "denied"
    When I navigate the Browser page to the second page
    Then the selected Browser site's notification setting is "denied"
    When I load the video page of the other fixture in the selected Browser tab
    Then the selected Browser site's notification setting is "default"

  @browser.permission @panel.web @web-runtime @swift-pending @gpui-pending
  Scenario: A temporary Browser profile denies page notifications
    Given the Browser has an isolated temporary page open in this thread
    When the temporary Browser page requests notification permission
    Then Chromium denies the request without a Browser prompt

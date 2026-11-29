Feature: Direct control of embedded Browser tabs
  As someone using the Browser panel while an agent works
  I can keep browsing one tab while the agent operates a different tab in this thread.

  Background:
    Given the app is connected to a runner with the demo threads
    And the web runtime is installed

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

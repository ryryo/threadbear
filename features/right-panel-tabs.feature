Feature: Tabs in the right group follow the thread
  Background:
    Given the app is connected to a runner with the demo threads

  @pane.thread-tabs @swift-pending
  Scenario: Switching threads restores their sections and previews at the same width
    When I open the thread "Rebuild the three landing pages"
    And I click the highlight "copy-review.md"
    Then the pane is showing the file "docs/copy-review.md"
    When I open "src/hero.ts" in the thread's folder in the pane
    And I show the "deploys.previews" section of the pane
    Then the pane is showing "deploys.previews"
    When I open the thread "Morning brief"
    Then the panels are laid out as "row[threads (no title) 29% | thread 47% | highlights 24%]"
    When I show the "threadbear.files" section of the pane
    Then the pane is showing "threadbear.files"
    When I open the thread "Rebuild the three landing pages"
    Then the pane is showing "deploys.previews"
    And both "docs/copy-review.md" and "src/hero.ts" are open as normal panels
    When the app is quit and opened again
    And I open the thread "Morning brief"
    Then the pane is showing "threadbear.files"
    When I open the thread "Rebuild the three landing pages"
    Then the pane is showing "deploys.previews"

  @pane.thread-tabs @swift-pending
  Scenario: Hiding the right group sticks when switching threads
    When I open the thread "Morning brief"
    And I show the "threadbear.files" section of the pane
    Then the pane is showing "threadbear.files"
    When I choose "Hide Panels" from the menu bar
    And I open the thread "Rebuild the three landing pages"
    Then the panels are laid out as "row[threads (no title) 38% | thread 62%]"
    When I choose "Show Panels" from the menu bar
    Then the pane shows Highlights
    And the dock has no "files" panel
    When I open the thread "Morning brief"
    Then the pane is showing "threadbear.files"

  @pane.thread-tabs @swift-pending
  Scenario: An agent's request selects a tab for its own thread
    When I open the thread "Morning brief"
    And I show the "threadbear.files" section of the pane
    Then the pane is showing "threadbear.files"
    When I open the thread "Rebuild the three landing pages"
    And I'm looking at the app
    And the agent asks to show the "deploys.previews" panel
    Then the pane is showing "deploys.previews"
    And the runner heard the panel was shown
    When I open the thread "Morning brief"
    Then the pane is showing "threadbear.files"
    When I open the thread "Rebuild the three landing pages"
    Then the pane is showing "deploys.previews"

  @pane.thread-tabs @swift-pending
  Scenario: The Terminal stays docked while the thread's tabs are hidden
    When I open the thread "Morning brief"
    And I show the "threadbear.files" section of the pane
    And I bring up the Terminal without starting a shell
    And I dock the Terminal beside Highlights
    And I show the "threadbear.files" section of the pane
    And I choose "Hide Panels" from the menu bar
    And I open the thread "Rebuild the three landing pages"
    Then the terminal panel is open
    And the dock has no "highlights" panel
    And the dock has no "files" panel
    When I wait a moment
    And the app is quit and opened again
    And I open the thread "Rebuild the three landing pages"
    Then the terminal panel is open
    And the dock has no "highlights" panel
    When I choose "Show Panels" from the menu bar
    Then the pane shows Highlights
    And the dock has the "terminal" panel
    When I open the thread "Morning brief"
    Then the pane is showing "threadbear.files"

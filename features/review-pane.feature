Feature: A design review beside its thread
  As someone an agent shows design options to (its show_options)
  I want them in the pane beside the thread, one at a time
  So I can look at one and say what I think in the thread's own message box, and the agent knows which one I mean

  # The reviewPane experiment (runner/src/experiments/reviewPane.md). Mike,
  # 4 Dec 2026, picked it from four rounds of sketches: one option at a time
  # in the pane on the right, a strip of small pictures along the bottom to
  # flick between them and tick, the agent's notes under each picture with its
  # marks on the picture, and the message box knowing which one is on show, as
  # it knows the Storybook story.
  #
  # A Mac only for now: the option's page is the sealed web view the
  # comparison board uses there (review_window/html_canvas.rs), so on Windows
  # and Linux the card still opens the window.
  #
  # The demo review has four options: A, B and C to pick from, and D for
  # reference only. Option A has two pictures (the mock's addCanvasMarks).
  Background:
    Given the app is connected to a runner with the demo threads
    When I open the thread "Compare account picker designs"

  @review.pane @windows-pending @linux-pending
  Scenario: The review's card opens it beside the thread, on its first option
    When I press "Compare 4 images"
    Then the review is beside the thread on option "A"
    And the message box says I'm looking at "A · Auto account › 1 of 2"

  @review.pane @windows-pending @linux-pending
  Scenario: A small picture on the strip shows that option
    When I press "Compare 4 images"
    And I show "B · One picker" in the review beside the thread
    Then the review is beside the thread on option "B"
    And the message box says I'm looking at "B · One picker"

  @review.pane @windows-pending @linux-pending
  Scenario: A message carries which option is on show, once, and closes the review
    When I note the dock widths before opening the review
    And I press "Compare 4 images"
    And I show "B · One picker" in the review beside the thread
    And I type "Why is the menu so long?" in the composer
    And I press Return
    Then my last message says "Why is the menu so long?" and "(Looking at \"B. One picker\" in the review \"Account picker\")"
    And the message box doesn't say what I'm looking at
    And the review beside the thread is closed
    And the dock widths are back to how they were

  @review.pane @windows-pending @linux-pending
  Scenario: A tick shows over the message box, and Return sends it as the review's answer
    When I press "Compare 4 images"
    And I tick "C · Account pools" in the review beside the thread
    Then the message box holds the pick "C · Account pools"
    When I type "C, please." in the composer
    And I press Return
    Then the transcript shows my message "Review: Account picker"
    And a review card says "images · answered"
    And the message box holds no picks
    And the review beside the thread is closed

  @review.pane @windows-pending @linux-pending
  Scenario: Opening a review widens the sidebar, shrinks the threads list, and sending puts both back
    When I note the dock widths before opening the review
    And I press "Compare 4 images"
    Then the review beside the thread widened the sidebar and narrowed the threads list
    When I tick "C · Account pools" in the review beside the thread
    And I type "C, please." in the composer
    And I press Return
    Then the review beside the thread is closed
    And the dock widths are back to how they were

  @review.pane @review.thread-tabs @windows-pending @linux-pending
  Scenario: Coming back to a thread restores its review without stealing the chosen tab
    When I press "Compare 4 images"
    And I show the "threadbear.files" section of the pane
    Then the pane is showing "threadbear.files"
    When I open the thread "Morning brief"
    And I open the thread "Compare account picker designs"
    Then the pane is showing "threadbear.files"
    And the review tab is open but not showing

  @review.pane @review.thread-tabs @windows-pending @linux-pending
  Scenario: A review answered while its thread is away doesn't come back with it
    Given the runner takes its time to answer reviews
    When I press "Compare 4 images"
    And I tick "B · One picker" in the review beside the thread
    And I send "Prefer B"
    And I open the thread "Morning brief"
    And the delayed review answer lands
    And I open the thread "Compare account picker designs"
    Then the review beside the thread is closed
    When I show the "threadbear.files" section of the pane
    When the agent shows options with several shots each
    And I press "Compare 4 options"
    Then the review is beside the thread on option "A"
    When I close the review tab beside the thread
    Then the review beside the thread is closed

  @review.pane @review.thread-tabs @windows-pending @linux-pending
  Scenario: An answered review opens again from its card
    When I press "Compare 4 images"
    And I tick "B · One picker" in the review beside the thread
    And I send "Prefer B"
    Then the review beside the thread is closed
    When I press the picture of "B. One picker" on the review's card
    Then the review is beside the thread on option "B"

  @review.pane @review.thread-tabs @windows-pending @linux-pending
  Scenario: An answered review opens again from a review link
    When I press "Compare 4 images"
    And I tick "B · One picker" in the review beside the thread
    And I send "Prefer B"
    Then the review beside the thread is closed
    When I follow the link "review:review_account" in the agent's last reply
    Then the review is beside the thread on option "A"

  @review.pane @review.thread-tabs @windows-pending @linux-pending
  Scenario: A restored review closed by hand is gone until it's opened again
    When I show the "threadbear.files" section of the pane
    And I press "Compare 4 images"
    And I open the thread "Morning brief"
    And I open the thread "Compare account picker designs"
    Then the review is beside the thread on option "A"
    When I close the review tab beside the thread
    Then the review beside the thread is closed
    And the message box doesn't say what I'm looking at
    When I press the picture of "B. One picker" on the review's card
    Then the review is beside the thread on option "B"

  @review.pane @review.thread-tabs @windows-pending @linux-pending
  Scenario: Hiding and showing panels keeps a review behind the chosen tab
    When I press "Compare 4 images"
    And I show the "threadbear.files" section of the pane
    And I choose "Hide Panels" from the menu bar
    And I choose "Show Panels" from the menu bar
    Then the pane is showing "threadbear.files"
    And the review tab is open but not showing

  @review.pane @review.thread-tabs @windows-pending @linux-pending
  Scenario: A review's width goes away with its thread and comes back with it
    When I note the dock widths before opening the review
    And I press "Compare 4 images"
    Then the review beside the thread widened the sidebar and narrowed the threads list
    When I open the thread "Morning brief"
    Then the dock widths are back to how they were
    When I open the thread "Compare account picker designs"
    Then the review is beside the thread on option "A"
    And the review beside the thread widened the sidebar and narrowed the threads list

  @review.pane @review.thread-tabs @windows-pending @linux-pending
  Scenario: A review survives a page in the main panel and its width comes back
    When I note the dock widths before opening the review
    And I press "Compare 4 images"
    Then the review beside the thread widened the sidebar and narrowed the threads list
    When I click "Scheduled" in the activity bar
    Then the dock widths are back to how they were
    When I click "Threads" in the activity bar
    And I open the thread "Compare account picker designs"
    Then the review is beside the thread on option "A"

  @review.pane @windows-pending @linux-pending
  Scenario: Ticking it again takes it back
    When I press "Compare 4 images"
    And I tick "C · Account pools" in the review beside the thread
    And I tick "C · Account pools" in the review beside the thread
    Then the message box holds no picks

  # Mike, 5 Dec: the strip didn't show which one the agent recommends. A
  # "Recommended" chip with its gold star sits on that option's picture.
  @review.pane @windows-pending @linux-pending
  Scenario: The agent's pick is marked on the strip
    When I press "Compare 4 images"
    Then "C" is marked recommended in the review beside the thread

  @review.pane @windows-pending @linux-pending
  Scenario: An option there for reference has no tick
    When I press "Compare 4 images"
    Then "Moving mid-thread" can't be ticked in the review beside the thread

  @review.pane @windows-pending @linux-pending
  Scenario: The pen on the bar hides the agent's marks, and shows them again
    When I press "Compare 4 images"
    Then the agent's marks are showing in the review beside the thread
    When I press the pen on the review's bar
    Then the agent's marks are hidden in the review beside the thread
    When I press the pen on the review's bar
    Then the agent's marks are showing in the review beside the thread

  @review.pane @windows-pending @linux-pending
  Scenario: The comparison window is still there, from the bar
    When I press "Compare 4 images"
    And I show "B · One picker" in the review beside the thread
    And I open the comparison window from the review's bar
    Then the review window is open on option "B"

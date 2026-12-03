Feature: Named Browser profiles in the Browser pane
  As a person using the embedded Browser
  I can choose which profile a new tab opens in, without changing the tabs already open.

  Background:
    Given the app is connected to a runner with the demo threads
    And the web runtime is installed

  # Synthetic demo threads and the scripted web-runtime profile only: no real
  # browser profile, cookie jar, password store or file is read.
  @browser.profiles @panel.web @web-runtime
  Scenario: Two conversations choose their own named profiles and leave open tabs alone
    Given the Browser has two live tabs in this thread
    And I remember the open Browser tabs
    When I open the profile menu
    Then the profile menu offers "Normal tab"
    And the profile menu offers "Temporary tab"
    And the profile menu offers "New named profile…"
    When I create a named Browser profile "Work notes"
    And I open the profile menu
    Then the profile menu lists "Work notes"
    When I open a named Browser tab in "Work notes"
    Then a new selected Browser tab is bound to a named profile
    And the remembered Browser tabs are unchanged
    When I open the conversation "Add dark mode to the dashboard" in its Browser
    And I open the profile menu
    Then the profile menu does not list "Work notes"
    When I create a named Browser profile "Personal notes"
    And I open the profile menu
    Then the profile menu lists "Personal notes"
    And the profile menu does not list "Work notes"
    When I open the conversation "Morning brief" in its Browser
    And I open the profile menu
    Then the profile menu lists "Work notes"
    And the profile menu does not list "Personal notes"
    When I open a named Browser tab in "Work notes"
    Then the selected named tab can load a page


  # Signed fixture only: synthetic loopback storage and cookies, including a
  # session-only cookie. The human tab is driven through the person's UI path;
  # agent commands must neither list nor read it. No real profile or login is used.
  @browser.profiles @browser.default_profile @panel.web @web-runtime @web-runtime-fresh
  Scenario: The human normal profile survives restart and stays private from agents
    When I open the conversation "Morning brief" in its Browser
    And I open a fresh normal Browser tab at the home fixture
    And I seed human default sign-in data as "human-login"
    Then the selected Browser tab has human default sign-in data "human-login"
    And the agent cannot list or read the remembered human default tab
    When the agent opens an ordinary Browser tab at the home fixture
    Then the agent ordinary Browser tab cannot read human default sign-in data
    When the app is quit and opened again
    And I show the restored embedded Browser pane
    Then the restored agent ordinary tab cannot read human default sign-in data
    And the restored human default tab has sign-in data "human-login"
    And the agent cannot list or read the remembered human default tab

  # Signed fixture only: two loopback origins and inert in-page results. The
  # automation click is CEF's human-input emulation; direct script and agent
  # input are the negative cases. No real login, cookie or profile is used.
  @browser.login_popup @panel.web @web-runtime @web-runtime-fresh
  Scenario: A human login popup keeps its opener and completes across origins
    When I open the conversation "Morning brief" in its Browser
    And I open a fresh normal Browser tab at the popup opener fixture
    And I mark the popup opener as "default-popup"
    When I click "#open-login" in the selected Browser page as a person
    Then the selected Browser tab created one native popup
    And the selected Browser tab is still its original popup opener document
    And the selected Browser tab reports popup result "done"
    And no Browser popups remain active
    And the selected Browser tab has popup profile data "default-popup"

  @browser.login_popup @browser.profiles @panel.web @web-runtime @web-runtime-fresh
  Scenario: Login popups inherit the selected named or temporary context
    When I open the conversation "Morning brief" in its Browser
    And I create a named Browser profile "Work notes"
    And I load the popup opener fixture in the selected Browser tab
    And I mark the popup opener as "named-popup"
    When I click "#open-login" in the selected Browser page as a person
    Then the selected Browser tab reports popup result "done"
    And the selected Browser tab has popup profile data "named-popup"
    When I open a temporary Browser tab at the popup opener fixture
    And I mark the popup opener as "temporary-popup"
    And I click "#open-login" in the selected Browser page as a person
    Then the selected Browser tab reports popup result "done"
    And the selected Browser tab has popup profile data "temporary-popup"

  @browser.login_popup @panel.web @web-runtime @web-runtime-fresh
  Scenario: Scripts, agent input and blank popups cannot open a native popup
    When I open the conversation "Morning brief" in its Browser
    And I open a fresh normal Browser tab at the popup opener fixture
    When a direct script asks for a login popup
    Then the selected Browser tab created no native popups
    When the agent opens an ordinary Browser tab at the popup opener fixture
    And the agent clicks the popup login button
    Then no Browser popups were created
    When I open a fresh normal Browser tab at the popup opener fixture
    And I click "#open-blank" in the selected Browser page as a person
    Then the selected Browser tab created no native popups
    And the selected Browser tab is still its original popup opener document

  @browser.login_popup @panel.web @web-runtime @web-runtime-fresh
  Scenario: Cancellation, nested popups and closing the opener clean up the child
    When I open the conversation "Morning brief" in its Browser
    And I open a fresh normal Browser tab at the popup opener fixture
    When I click "#open-cancel" in the selected Browser page as a person
    Then the selected Browser tab created one native popup
    And no Browser popups remain active
    And the selected Browser tab still reports popup result "waiting"
    When I click "#open-nested" in the selected Browser page as a person
    Then the selected Browser tab created two native popups
    And one Browser popup remains active
    And the nested popup created no child
    When I close the selected Browser tab
    Then no Browser popups remain active

  @browser.profiles @panel.web @web-runtime @web-runtime-fresh
  Scenario: Rename a named profile, choose it for new tabs, and remove it after confirming
    Given the Browser has two live tabs in this thread
    When I create a named Browser profile "Old notes"
    And I close every Browser tab in this thread
    And I rename the named Browser profile "Old notes" to "Work notes"
    And I use the named Browser profile "Work notes" for new tabs
    And I open the profile menu
    Then the profile menu lists "★ Work notes"
    When I open a new Browser tab with the plus button
    Then the selected Browser tab is bound to a named profile
    When I close every Browser tab in this thread
    And I stop using the named Browser profile "Work notes" for new tabs
    And I choose to remove the named Browser profile "Work notes"
    And I cancel removing the Browser profile
    And I open the profile menu
    Then the profile menu lists "Work notes"
    When I choose to remove the named Browser profile "Work notes"
    And I confirm removing the Browser profile
    And I open the profile menu
    Then the profile menu does not list "Work notes"

  @browser.profiles @panel.web @web-runtime
  Scenario: Clone a tab into a different named profile without moving its page or storage
    Given the Browser has two live tabs in this thread
    And I load the video page of the other fixture in the selected Browser tab
    And I remember the open Browser tabs
    And tab B is visible with an unfinished chat draft
    And I remember the Browser thread draft
    And the visible Browser page has synthetic site data
    When I create a named Browser profile "Work notes"
    And I choose the Browser tab "Video"
    And I open the profile menu
    Then the profile menu offers "Clone this tab to…"
    When I clone this tab into "Work notes"
    Then a clone of "Video" is selected in a different profile
    And the clone shows the same page address as "Video"
    And the original "Video" tab is still open
    And the remembered Browser tabs are unchanged
    And the Browser thread draft is unchanged
    And the cloned Browser tab has no source site data

  # Signed fixture only: two named profiles, two loopback origins, synthetic
  # local/session storage, IndexedDB, Cache Storage, a cookie and an inert
  # scoped service worker on each origin. The scenario exercises the person's
  # normal button and confirmation.
  @browser.profiles @browser.site_data @panel.web @web-runtime
  Scenario: Reset exactly one origin's site data in one exclusive profile
    Given the Browser has two live tabs in this thread
    When I create a named Browser profile "Work notes"
    And I load the second page of the home fixture in the selected Browser tab
    And I seed synthetic site data in the selected Browser tab as "work-home"
    And the selected Browser tab has an inert service worker registration
    And I remember the selected Browser tab as "work"
    When I create a named Browser profile "Personal notes"
    And I load the docs page of the other fixture in the selected Browser tab
    And I seed synthetic site data in the selected Browser tab as "personal-other"
    And the selected Browser tab has an inert service worker registration
    And I remember the selected Browser tab as "personal"
    When I choose the remembered profile tab "work"
    Then the site-data route for the remembered "personal" tab is unavailable as "NotSelected"
    When I open the Browser site-data confirmation
    Then the site-data route for the selected Browser tab is busy
    When I cancel the Browser site-data confirmation
    Then the selected Browser tab has synthetic site data "work-home"
    When I open the Browser site-data confirmation
    And the selected Browser page navigates behind the confirmation to the other fixture site
    And I confirm the Browser site-data reset
    Then the Browser says the page or profile changed
    When I load the home fixture site in the selected Browser tab
    Then the selected Browser tab has synthetic site data "work-home"
    When I open the Browser site-data confirmation
    And I confirm the Browser site-data reset
    Then the Browser reset notice names the selected origin
    And the site-data route for the selected Browser tab is not busy
    And the selected Browser tab cleared synthetic site data "work-home" but keeps its cookie
    And the selected Browser tab has no service worker registration
    When I load the second page of the home fixture in the selected Browser tab
    When I choose the remembered profile tab "personal"
    Then the selected Browser tab has synthetic site data "personal-other"
    And the selected Browser tab has an inert service worker registration
    When I open a named Browser tab in "Work notes"
    And I load the docs page of the other fixture in the selected Browser tab
    And I choose the remembered profile tab "work"
    Then the site-data route for the remembered "work" tab is unavailable as "NotExclusive"

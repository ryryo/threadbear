Feature: Bot workspace
  A Bot keeps notes the owner can see from each of its conversations.

  @bots.roster_navigation @bots @swift-pending
  Scenario: The roster opens the chosen conversation and remembers it after restart
    Given the app is connected to an isolated Bot Runner
    And a Bot called "案内役" has two saved conversations
    When I open "案内役" from the Bot roster
    And I choose its second saved conversation
    Then that Bot conversation is open
    When the isolated Bot Runner restarts
    Then the app is connected again
    When I open "別の案内役" from the Bot roster
    Then the other Bot's only conversation opens directly
    When I open "案内役" from the Bot roster
    Then that Bot conversation is open

  @bots.roster_navigation @bots.roster_navigation_wait @swift-pending
  Scenario: A Bot roster row waits for its exact local conversation
    Given the app is connected to an isolated Bot Runner
    When I open "Editorial Bot" from the Bot roster
    Then the Bot row is waiting for the Runner without confirming
    When I release the exact Bot conversation row
    Then the exact Bot conversation opens with one confirmation

  @bots.roster_navigation @bots.roster_navigation_wait @swift-pending
  Scenario: Escape cancels an open before the exact Bot conversation appears
    Given the app is connected to an isolated Bot Runner
    When I open "Editorial Bot" from the Bot roster
    Then the Bot row is waiting for the Runner without confirming
    When I press Escape
    And I release the exact Bot conversation row
    Then the cancelled Bot conversation is neither confirmed nor opened

  @bots.roster_navigation @bots.roster_navigation_wait @swift-pending
  Scenario: A confirmation reply cannot reopen a Bot conversation after Escape
    Given the app is connected to an isolated Bot Runner
    And the Runner is holding the next Bot confirmation reply
    When I open "Editorial Bot" from the Bot roster
    Then the Bot row is waiting for the Runner without confirming
    When I release the exact Bot conversation row
    Then the Runner has accepted one Bot confirmation and has not answered
    When I press Escape
    And the Runner releases the Bot confirmation reply
    Then the reply does not open the cancelled conversation or send again

  @bots.home @bots @swift-pending
  Scenario: Two conversations share a Bot's notes across a reconnect
    Given the app is connected to an isolated Bot Runner
    When I create a Bot called "編集者" from the Bots page
    And I open a new Bot conversation
    And I save a note from that conversation saying "見出しは短くする"
    And I open the Bot's Conversations tab
    And I open another Bot conversation
    Then the two Bot conversations have separate threads
    When the isolated Bot Runner restarts
    Then the app is connected again
    When I open memory from the current Bot conversation
    Then the Bot's notes show "見出しは短くする"

  @bots.execution_settings @bots.creation_models @bots @web-runtime @swift-pending
  Scenario: Save a model and change its thinking level using the original settings
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    And the isolated Bot Runner offers "Fixture Sonnet"
    When I create a Bot called "編集者" from the Bots page
    And I narrow the window beside Highlights
    And I open the original Bot profile editor
    Then the original settings cards follow the source order
    When I choose "Fixture Sonnet" in the Bot's original settings
    And I set High effort in the Bot's original settings
    Then the Bot "編集者" has the saved model "claude-sonnet-4-6" and effort "high"
    When the next settings response is lost after acceptance
    And I reset the Bot's original effort to Default
    Then the original settings show that the save could not be confirmed
    When I retry the original settings save
    Then both requests used the same settings operation and revision
    And the Bot "編集者" has the saved model "claude-sonnet-4-6" and effort "default"
    When I close the original Bot profile editor
    And the isolated Bot Runner restarts
    Then the app is connected again
    When I open the original Bot profile editor
    Then the Bot's original settings show "Fixture Sonnet"
    And the Bot "編集者" has the saved model "claude-sonnet-4-6" and effort "default"

  @bots.roster_operations @bots @swift-pending
  Scenario: A Bot copy starts with a separate profile and memory
    Given the app is connected to an isolated Bot Runner
    When I create a Bot called "編集者" from the Bots page
    And I open the Bot's Memory tab
    And I select "Bot: 編集者" in Bot memory
    And I add a Bot memory note saying "元のBotだけの覚書"
    And I duplicate the Bot from the menu of "編集者"
    Then "編集者 copy" has no conversations or notes
    And "編集者" still has the note "元のBotだけの覚書"

  @bots.profile_panel @bots @web-runtime @swift-pending
  Scenario: New Bot uses the original form and saves its first conversation
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    When I open the original New Bot form
    And I create "新しい編集者" in the original form
    Then the Bot roster shows "新しい編集者"
    And the new Bot "新しい編集者" has its chosen appearance and first conversation
    When the isolated Bot Runner restarts
    Then the app is connected again
    And the new Bot "新しい編集者" has its chosen appearance and first conversation

  @bots.creation_models @bots @web-runtime @swift-pending
  Scenario: New Bot stores the original form's selected model and effort
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    And the isolated Bot Runner offers "Fixture Sonnet"
    When I open the original New Bot form
    And I choose "Fixture Sonnet" and High effort in the original form
    And I create "Model editor" in the original form
    Then the Bot "Model editor" and its first conversation use Sonnet and High effort

  @bots.kickoff_retry @bots.creation_models @bots @web-runtime @swift-pending
  Scenario: Retry on the first Bot conversation continues after its usage failure
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    And the isolated Bot Runner offers "Fixture Sonnet"
    When I open the original New Bot form
    And I choose "Fixture Sonnet" and High effort in the original form
    And I create "Retry editor" in the original form
    And I open the first conversation of "Retry editor"
    And I retry the Bot greeting after fixing the limit
    Then the Bot greeting replies and has only one saved input

  @bots.initial_model @bots @web-runtime @swift-pending
  Scenario Outline: Pick the first Bot model inside its conversation in <appearance> mode
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    When I set the Bot window appearance to "<appearance>"
    And I open the original New Bot form
    And I create "編集者" in the original form
    And I open the first conversation of "編集者"
    Then the first Bot conversation shows how to set up a model
    And the first Bot conversation has not sent a greeting
    When I make the test models available to the isolated Bot Runner
    Then the isolated Bot Runner offers "Fixture Sonnet"
    When I narrow the window beside Highlights
    And I change "編集者" from another connection while the model card offers "Fixture Sonnet"
    And I pick "Fixture Sonnet" from the conversation's model card
    Then the model card reports that the Bot changed
    When I pick "Fixture Sonnet" from the conversation's model card
    Then "編集者" and its first conversation remember that model and receive one greeting

    Examples:
      | appearance |
      | dark       |
      | light      |

  @bots.creation_models @bots @web-runtime @swift-pending
  Scenario: New Bot saves the original local CLI and photo choices
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    And the isolated Bot Runner offers "Fixture Sonnet"
    When I open the original New Bot form
    And I choose the local Claude CLI in the original form
    And I upload a raster photo using the original creation form
    And I create "Local editor" with the current choices
    Then the Bot "Local editor" retains its selected CLI and photo
    When the isolated Bot Runner restarts
    Then the app is connected again
    And the Bot "Local editor" retains its selected CLI and photo

  @bots.profile_panel @bots @web-runtime @swift-pending
  Scenario: New Bot can choose a photo from the original Library
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    When I open the original New Bot form
    And I choose a photo from the Library in the original creation form
    And I create "Library editor" with the current choices
    Then the Bot "Library editor" retains the selected creation photo

  @bots.profile_panel @bots @web-runtime @swift-pending
  Scenario: Cancel leaves the original New Bot draft unsaved
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    When I open the original New Bot form
    And I enter "保存しない編集者" as a Bot draft name
    And I cancel the original Bot draft
    Then there is no Bot named "保存しない編集者"
    When I open the original New Bot form
    Then the original Bot name field is blank

  @bots.profile_panel @bots @web-runtime @swift-pending
  Scenario Outline: Original New Bot accepts a composed name in a narrow <appearance> view
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    When I set the Bot window appearance to "<appearance>"
    And I narrow the window beside Highlights
    And I open the original New Bot form
    Then the original creation form fits and uses "<appearance>" colors
    When I press Enter while composing a Bot name
    Then the original creation form stays open
    When I create "編集長" with the current choices
    Then the Bot roster shows "編集長"

    Examples:
      | appearance |
      | light      |
      | dark       |

  @bots.profile_panel @bots.creation_models @bots @web-runtime @swift-pending
  Scenario: The original profile editor saves one Bot and its lease closes with the view
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    And the isolated Bot Runner offers "Fixture Haiku"
    When I create a Bot called "別のBot" from the Bots page
    And I record the avatar of "別のBot"
    And I create a Bot called "編集者" from the Bots page
    And I narrow the window beside Highlights
    And I open the original Bot profile editor
    Then the original profile cards show the Bot "編集者"
    And the original memory card shows "Nothing saved yet"
    When I set the original profile label to "校正者"
    Then the Bot "編集者" has the label "校正者"
    And the Bot "別のBot" has the label ""
    When I close the original Bot profile editor
    Then the old profile view cannot read the Bot
    When I give the Bot "別のBot" the note "別の覚書"
    And I give the Bot "編集者" the note "編集担当の覚書"
    And I select a model for the Bot "編集者" to use for memory
    And I open the original Bot profile editor
    Then the original memory card shows "1 entry"
    When I manage the memory from the original profile
    Then the original memory summary opens with its question field
    And the original memory summary includes "編集担当の覚書"
    When I ask the original memory dialog to remember "黄色い付箋も覚えて"
    Then the original memory reply includes "覚書に追加しました。"
    When I open all entries from the original memory summary
    Then the original memory entries include "編集担当の覚書"
    And the original memory entries include "黄色い付箋を使う。"
    And the original memory entries exclude "別の覚書"
    When I toggle the pin on the original note "編集担当の覚書"
    And I undo the latest original memory change
    Then the latest original memory change is undone
    When I close the original Bot profile editor
    Then the old profile view cannot read the Bot
    When I open the original Bot profile editor
    And I choose the original avatar's Star and Aurora
    Then the Bot "編集者" has the saved Star and Aurora avatar
    And the Bot "別のBot" retains its recorded avatar
    When I close the original Bot profile editor
    And the isolated Bot Runner restarts
    Then the app is connected again
    And the Bot "編集者" has the saved Star and Aurora avatar
    When I open the original Bot profile editor
    And I reset the original avatar to its default
    Then the Bot "編集者" has its default avatar
    When I upload a raster photo using the original Bot editor
    Then the original Bot "編集者" shows its saved photo
    When I import a different photo into the original avatar library
    And I use the imported photo for the Bot
    And I remove the imported photo from the library
    Then the Bot "編集者" still uses the imported photo
    And the Bot "別のBot" retains its recorded avatar

  @bots.roster_operations @bots @swift-pending
  Scenario: The owner can attach an existing conversation without replacing its transcript
    Given the app is connected to an isolated Bot Runner
    And a normal Thread called "既存の編集会議" has a saved reply
    When I create a Bot called "編集者" from the Bots page
    And I choose the existing Thread "既存の編集会議" for the Bot
    Then the ordinary Thread has no Bot yet
    When I confirm the Bot attachment
    Then I see the existing Thread with its saved reply and new Bot link
    When the isolated Bot Runner restarts
    Then the app is connected again
    And I see the existing Thread with its saved reply and new Bot link

  @bots.managed_restore @swift-pending
  Scenario: A managed backup shows an eligible note and restores only the confirmed selection
    Given the app is connected to an isolated Bot Runner
    When I view the backup for the Bot's memory
    And I select the backed-up note "復元する覚書"
    Then the Bot's notes show "現在の覚書"
    When I confirm restoration of the selected note
    Then the Bot's notes show "復元する覚書"
    And the Bot's notes show "現在の覚書"

  @bots.managed_restore @swift-pending
  Scenario: The owner backs up the selected Bot's current notes
    Given the app is connected to an isolated Bot Runner
    When I open the note backups for the Bot
    And I back up the current Bot notes
    Then I can open the newly created backup

  @bots.note_erasure @swift-pending
  Scenario: Permanent erasure needs a confirmation and shows the pending copies in history
    Given the app is connected to an isolated Bot Runner
    When I open the scoped notes for the Editorial Bot
    And I click the permanent erasure control for its note
    And I cancel permanent note erasure
    Then the Bot's notes show "現在の覚書"
    When I click the permanent erasure control for its note
    And I confirm permanent note erasure
    Then the note erasure says "Waiting for registered devices"
    When I check note erasure status again
    Then the note erasure says "Managed copies erased"
    And the Bot's notes do not show "現在の覚書"
    And the erased note has no undo action

  @bots.scoped_notes @bots @swift-pending
  Scenario: A workspace note stays in the workspace's memory
    Given the app is connected to an isolated Bot Runner
    When I create a Bot called "Writer" from the Bots page
    And I open the Bot's Memory tab
    And I select "Workspace team" in Bot memory
    And I add a Bot memory note saying "見出しに日付を入れる"
    Then the Bot's notes show "見出しに日付を入れる"
    When I select "Bot: Writer" in Bot memory
    And I add a Bot memory note saying "署名は不要"
    Then the Bot's notes show "署名は不要"
    And the Bot's notes do not show "見出しに日付を入れる"

  @bots.requests @bots @swift-pending
  Scenario: The original Bot conversation opens its saved request after a reconnect
    Given the app is connected to an isolated Bot Runner
    When I open a Bot conversation with a completed request
    And the isolated Bot Runner restarts
    Then the app is connected again
    When I open requests from the original Bot conversation
    And I read the saved Bot request result
    Then I see the full saved request result

  @bots.cancelled_request_result @bots @swift-pending
  Scenario: The owner reads a late cancelled result from the original conversation after restart
    Given the app is connected to an isolated Bot Runner
    When I open a Bot conversation with an active request
    And I open requests from the original Bot conversation
    And I cancel that running Bot request
    Then the request can be run again instead of cancelled
    When the recipient's late Bot result finishes
    And the isolated Bot Runner restarts
    Then the app is connected again
    When I refresh the Bot requests
    And I read the saved Bot request result
    Then I see the full saved request result
    When I choose the sibling request conversation
    Then that request conversation shows no requests

  @bots.cancel_ack_lost @bots @swift-pending
  Scenario: A lost cancellation reply refreshes the request from its original conversation
    Given the app is connected to an isolated Bot Runner
    When I open a Bot conversation with an active request
    And I open requests from the original Bot conversation
    And I cancel that running Bot request
    Then the request can be run again instead of cancelled
    When the recipient's late Bot result finishes
    And I refresh the Bot requests
    And I read the saved Bot request result
    Then I see the full saved request result

  @bots.abandon @swift-pending
  Scenario: The owner can give up one Bot request and later read its saved reply
    Given the app is connected to an isolated Bot Runner
    When I open requests in the Bot workspace
    And I give up waiting for a delegated Bot request
    Then I can read the late Bot reply

  @bots.tasks @bots @swift-pending
  Scenario: A background task keeps its own thread and result after reconnect
    Given the app is connected to an isolated Bot Runner
    When I open a Bot conversation ready for a background task
    And I start a background task from that conversation
    And the isolated Bot Runner restarts
    Then the app is connected again
    When I open this Bot's background tasks
    And I read the saved background task result
    Then I see the full saved request result
    And I can open the background task's own thread
    And I can return directly to its original conversation

  @bots.task_reader @bots @web-runtime @swift-pending
  Scenario: The original Task Reader reads only this conversation without leaving it
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    When I open a Bot conversation ready for a background task
    And I start a background task from that conversation
    And I save a Task in the same Bot's other conversation
    And I open the original Task Reader from this conversation
    Then the original Reader shows this Task's full reply and keeps the conversation open
    When I close Background Tasks
    Then the Task Reader closes without changing the selected conversation

  @bots.task_approval @bots @web-runtime @swift-pending
  Scenario: The original conversation can answer its own background Task approval
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    When I open a Bot conversation ready for a background task
    And I start Tasks that need approval in this conversation and another conversation
    And both fixture Tasks are waiting for approval
    And I open the original Task Reader from this conversation
    And I press "Allow"
    Then only the Task from this conversation receives that approval

  @bots.task_question @bots @web-runtime @swift-pending
  Scenario: A Task question opens the existing question card in the execution Thread
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    When I open a Bot conversation ready for a background task
    And I start a Task with a question
    And I open the original Task Reader from this conversation
    And I press "Open task to respond"
    Then the Task execution Thread is selected
    And a question card asks "Which version should the task use?"
    When I pick the answer "First draft" on the question card
    And I send my answer
    Then the Task receives the answer "First draft"
    And I can return directly to its original conversation

  @bots.task_secret @bots @web-runtime @swift-pending
  Scenario: A deferred Task secret can be declined from the existing card
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    When I open a Bot conversation ready for a background task
    And I start a Task with a secret
    And I open the original Task Reader from this conversation
    And I press "Open task to respond"
    Then the Task execution Thread is selected
    And a secret card asks for "Synthetic Task secret"
    When I press "Decline"
    Then the Task receives the answer "日本語の見出し案。"
    And I can return directly to its original conversation

  @bots.task_prompt_panel @bots @web-runtime @swift-pending
  Scenario: A Task prompt finds its already open execution panel
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    When the window is 1650 points wide
    And I open a Bot conversation ready for a background task
    And I start a Task with a question
    And I open the original Task Reader from this conversation
    And I open "Task with a question" in a new panel
    Then "Task with a question" is in a panel of its own, showing its transcript
    When I press "Open task to respond"
    Then the Task prompt uses the existing execution panel

  @bots.task_reader_after_split @bots @web-runtime @swift-pending
  Scenario: Open the original Task Reader after splitting out its Task
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    When the window is 1650 points wide
    And I open a Bot conversation ready for a background task
    And I start a Task with a question
    And I open "Task with a question" in a new panel
    Then "Task with a question" is in a panel of its own, showing its transcript
    When I open the original Task Reader from this conversation
    And I press "Open task to respond"
    Then the Task prompt uses the existing execution panel

  @bots.teams @bots @swift-pending
  Scenario: The owner can replace the Chief of a Bot team
    Given the app is connected to an isolated Bot Runner
    When I create a Bot called "Editor" from the Bots page
    And I create a Bot called "Writer" from the Bots page
    And I create the Bot team "Editorial"
    And I add "Editor" to the Bot team
    And I add "Writer" to the Bot team
    And I appoint "Editor" as the first Chief
    And I replace the Chief with "Writer"
    Then "Writer" is the Chief of the Bot team

  @bots.teams @bots @swift-pending
  Scenario: A secondary Chief moves first without changing grants
    Given the app is connected to an isolated Bot Runner
    When I create a Bot called "Reader" from the Bots page
    And I create a Bot called "Writer" from the Bots page
    And I create a Bot called "Editor" from the Bots page
    And I create a Bot called "Reviewer" from the Bots page
    And I create the Bot team "Editorial"
    And I add "Editor" to the Bot team
    And I add "Writer" to the Bot team
    And I add "Reader" to the Bot team
    And I add "Reviewer" to the Bot team
    And I appoint "Editor" as the first Chief
    And I press "Add Writer as Chief" on the Bot team
    And I press "Add Reader as Chief" on the Bot team
    Then the Bot team shows "Editor · Primary Chief" above "Writer · Secondary Chief" above "Reader · Secondary Chief"
    When the isolated Bot Runner saves a role grant from "Editor" to "Writer" on team "Editorial"
    And I press "Turn off Chief tools" on the Bot team
    Then the Bot team shows that Chief tools are off
    And "Turn on Chief tools" is enabled to a screen reader
    And "Move Writer to first" is disabled to a screen reader
    And "Add Reviewer as Chief" is disabled to a screen reader
    And "Replace Chief with Reviewer" is disabled to a screen reader
    And "Remove Writer as Chief" is enabled to a screen reader
    And the Bot team shows "Editor · Primary Chief" above "Writer · Secondary Chief" above "Reader · Secondary Chief"
    And the saved Chief order is "Editor, Writer, Reader" with the same members and grants and tools off
    When I press "Turn on Chief tools" on the Bot team
    And I press "Move Writer to first" on the Bot team
    Then the Bot team shows "Writer · Primary Chief" above "Editor · Secondary Chief" above "Reader · Secondary Chief"
    And the saved Chief order is "Writer, Editor, Reader" with the same members and grants and tools on

  @bots.teams @bots @settings.language @swift-pending
  Scenario: A Japanese Bot team can appoint a Chief
    Given the app is connected to an isolated Bot Runner
    When I create a Bot called "Editor" from the Bots page
    And I create the Bot team "Editorial"
    And I open Settings
    And I choose Japanese as the desktop language
    Then the Settings title is "一般" in "ja"
    When I add "Editor" to the team and appoint it as Chief in Japanese
    Then "Editor" is the Chief of the Bot team

  @bots.groups @bots @swift-pending
  Scenario: The owner creates a Group and finds its saved reply after reconnect
    Given the app is connected to an isolated Bot Runner
    When I create a Bot called "Writer" from the Bots page
    And I create a Group called "Editorial" with "Writer"
    And I post "見出し案をください" to the Group
    Then the Group has the full saved reply
    When I approve the Group's reply as a note
    And the isolated Bot Runner restarts
    Then the app is connected again
    And the Group has the full saved reply
    And the Group memory has one approved note from the reply
    When I stop the Group's work
    Then the Group can be resumed

  @bots.group_search @bots @swift-pending
  Scenario: The owner can continue Group history search beyond the newest page
    Given the app is connected to an isolated Bot Runner
    When I create a Bot called "Writer" from the Bots page
    And I create a Group called "Editorial" with "Writer"
    And I save 21 Group history posts matching "検索語"
    And I search Group history for "検索語"
    Then the Group history offers older results
    When I open the older Group search results
    Then the Group search shows "検索語 item 0"

  @bots.group_optional_admin @bots @swift-pending
  Scenario: Group settings clears and restores an admin without changing the saved reply mode
    Given the app is connected to an isolated Bot Runner
    When I create a Bot called "Writer" from the Bots page
    And I create a Group called "Editorial" with "Writer"
    And I unset the admin in Group settings
    Then the Group's saved admin is cleared and its reply mode is unchanged
    When the isolated Bot Runner restarts
    Then the app is connected again
    And the Group's saved admin is cleared and its reply mode is unchanged
    When I post "管理者なしでも応答してください" to the Group
    Then the Group has the full saved reply
    When I appoint the Group's admin again in settings
    Then "Writer" is the saved Group admin

  @bots.group_original_settings @bots @web-runtime @swift-pending
  Scenario: Group settings opens the original cards and returns to the same Group
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    When I create a Bot called "Writer" from the Bots page
    And I create a Group called "Editorial" with "Writer"
    And I open the original cards from Group settings
    And I set the original Group notice to "返信ではテストの結果を記載"
    Then the saved Group notice is "返信ではテストの結果を記載"
    When I open Group memory from its settings
    Then Group memory can return to the same settings and saved notice "返信ではテストの結果を記載"
    When I close the original Group settings
    And the isolated Bot Runner restarts
    Then the app is connected again
    And the saved Group notice is "返信ではテストの結果を記載"
    When I open the original cards from Group settings
    Then the original Group notice field is "返信ではテストの結果を記載"
    When I edit members and the permission limit from Group settings
    Then the native Group editor is available

  @bots.group_flags @bots @web-runtime @swift-pending
  Scenario: Find a hidden Group by name and bring it back as pinned
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    When I create a Bot called "Writer" from the Bots page
    And I prepare the other Group for the Group search
    And I create a Group called "Editorial" with "Writer"
    And I open the original cards from Group settings
    And I pin and hide this Group in its settings
    And I close the original Group settings
    And I switch to the other Group
    Then the hidden Group is absent in the normal list
    When I find and open the hidden Group
    Then the same Group is visible and pinned again
    When the isolated Bot Runner restarts
    Then the app is connected again
    And the same Group is visible and pinned again

  @bots.group_settings_switch @bots @web-runtime @swift-pending
  Scenario: Switching Groups while settings is open closes the old editor
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    When I create a Bot called "Writer" from the Bots page
    And I prepare the other Group for the Group search
    And I create a Group called "Editorial" with "Writer"
    And I open the original cards from Group settings
    And I go to the Groups list from its settings
    And I switch to the other Group
    Then the open Group settings can no longer read or save
    When I open the original cards from Group settings
    Then the original settings is for "Analysis"

  @bots.group_activity @bots @swift-pending
  Scenario: Groups are ordered by the last user post
    Given the app is connected to an isolated Bot Runner
    When I create a Bot called "Writer" from the Bots page
    And I prepare the other Group for the Group search
    And I create a Group called "Editorial" with "Writer"
    Then "Editorial" appears above "Analysis" in the Group list
    When I post "途中発言の試験を開始" to "Analysis" from the Group list
    Then the Group shows the intermediate line before its final reply
    And "Analysis" appears above "Editorial" in the Group list
    When I post "記事の見出しを確認してください" to "Editorial" from the Group list
    Then the Group has the full saved reply
    And "Editorial" appears above "Analysis" in the Group list
    When I return to "Analysis" and release its pending Group reply
    Then the Group has the full saved reply
    And "Editorial" appears above "Analysis" in the Group list
    When the isolated Bot Runner restarts
    Then the app is connected again
    And "Editorial" appears above "Analysis" in the Group list

  @bots.group_work_folder @bots @web-runtime @swift-pending
  Scenario: A saved Group work folder survives restart and can be cleared from settings
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    When I create a Bot called "Writer" from the Bots page
    And I create a Group called "Editorial" with "Writer"
    And I give this Group an isolated work folder
    And the isolated Bot Runner restarts
    Then the app is connected again
    When I open the original cards from Group settings
    Then the Group settings shows the saved work folder
    When I close the original Group settings
    And I post "作業フォルダを確認してください" to the Group
    Then the Group has the full saved reply
    And that Group member Thread uses the selected directory
    When I open the original cards from Group settings
    And I clear the Group work folder
    Then Group settings uses each Bot's own folder

  @bots.group_task_folder_approval @bots @swift-pending
  Scenario: A local Group Task approval shows the exact folder and starts the Task once
    Given the app is connected to an isolated Bot Runner
    When I create a Bot called "Writer" from the Bots page
    And I create a Group called "Editorial" with "Writer"
    And I give this Group an isolated work folder
    And the Group member requests a Task in a nested work folder
    And I review and approve the Group Task folder
    Then the approved Group Task runs exactly once in the shown directory

  @bots.group_unbound_task_folder @bots @swift-pending @windows-pending
  Scenario: A Group without a work folder can approve an exact local Task path
    Given the app is connected to an isolated Bot Runner
    When I create a Bot called "Writer" from the Bots page
    And I create a Group called "Editorial" with "Writer"
    And the Group member requests a Task through a symlink without a Group folder
    And I review and approve the Group Task folder
    Then the approved Group Task runs exactly once in the shown directory

  @bots.group_task_work_folder @bots @swift-pending
  Scenario: A new Group Task uses the selected folder while its parent reply continues
    Given the app is connected to an isolated Bot Runner
    When I create a Bot called "Writer" from the Bots page
    And I create a Group called "Editorial" with "Writer"
    And I post "途中発言の試験を開始" to the Group
    Then the Group shows the intermediate line before its final reply
    When I give this Group an isolated work folder
    And I start a Group Task without overriding its work folder
    Then only the Task CLI receives that input in the selected work folder
    When the isolated Group member continues to its final reply
    Then the Group has the full saved reply

  @bots.group_step @bots @swift-pending
  Scenario: The open Group shows a member's intermediate line while it is still working
    Given the app is connected to an isolated Bot Runner
    When I create a Bot called "Writer" from the Bots page
    And I create a Group called "Editorial" with "Writer"
    And I post "途中発言の試験を開始" to the Group
    Then the Group shows the intermediate line before its final reply
    When the isolated Group member continues to its final reply
    Then the Group has the full saved reply

  @bots.group_task_approval @bots @web-runtime @swift-pending
  Scenario: A Group can answer the Task of its current member call
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    When I create a Bot called "Writer" from the Bots page
    And I create a Group called "Editorial" with "Writer"
    And I post "途中発言の試験を開始" to the Group
    Then the Group shows the intermediate line before its final reply
    When I start a Task that needs approval from the current Group call
    And I open the Task Reader in this Group
    And I press "Allow"
    Then the Group Task receives its approval in the same Group
    When I close Background Tasks
    And the isolated Group member continues to its final reply
    Then the Group has the full saved reply

  @bots.group_result_retry @bots @swift-pending
  Scenario: The Group keeps its preview and retries when the full reply becomes available
    Given the app is connected to an isolated Bot Runner
    When I create a Bot called "Writer" from the Bots page
    And I create a Group called "Editorial" with "Writer"
    And I post "見出し案をください" to the Group
    Then the Group has the full saved reply
    And a missing full Group reply can be retried from its preview

  @bots.group_memory_panel @bots @web-runtime @swift-pending
  Scenario: Group memory opens the original dialog and closes back to the same Group
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    When I create a Bot called "Writer" from the Bots page
    And I give the Bot "Writer" the note "個別の覚書"
    And I create a Group called "Editorial" with "Writer"
    And I post "見出し案をください" to the Group
    Then the Group has the full saved reply
    When I approve the Group's reply as a note
    And I open the Group's original memory
    And I open all entries from the original memory summary
    Then the original memory entries include "Group memory"
    And the original memory entries include "日本語の見出し案。"
    And the original memory entries exclude "個別の覚書"
    When I close the original memory dialog
    Then the Group has the full saved reply
    And the Group memory has one approved note from the reply

  @bots.group_automatic_memory @bots.creation_models @bots @web-runtime @swift-pending
  Scenario: A settled Group saves a note and the memory notice opens it
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    When I create a Bot called "Writer" from the Bots page
    And I select a model for the Bot "Writer" to use for memory
    And I create a Group called "Editorial" with "Writer"
    And I post "定例資料確認" to the Group
    And I open Group memory from the update notice
    And I open all entries from the original memory summary
    Then the original memory entries include "定例資料は一枚に収める"
    When I close the original memory dialog
    And the isolated Bot Runner restarts
    Then the app is connected again
    And the Group has exactly one automatic note

  @bots.group_automatic_memory @bots.creation_models @bots @web-runtime @swift-pending
  Scenario: A Group memory update received in another Group opens only its own memory
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    When I create a Bot called "Writer" from the Bots page
    And I select a model for the Bot "Writer" to use for memory
    And I create a Group called "Editorial" with "Writer"
    And I create a Group called "Analysis" with "Writer"
    And I post "定例資料確認" to "Editorial" from the Group list
    And I switch to the other Group
    Then only "Editorial" shows the saved Group memory update
    When I open Group memory from the update notice
    And I open all entries from the original memory summary
    Then the original memory entries include "定例資料は一枚に収める"

  @bots.group_automatic_memory @bots.creation_models @bots @settings.language @swift-pending
  Scenario: An explicit Japanese desktop language guides a Group post written only in kanji
    Given the app is connected to an isolated Bot Runner
    When I create a Bot called "Writer" from the Bots page
    And I select a model for the Bot "Writer" to use for memory
    And I create a Group called "Editorial" with "Writer"
    And I open Settings
    And I choose Japanese as the desktop language
    And I post "資料票確認" to the Group
    Then the Group post keeps the explicit language "ja"
    And the Group has exactly one automatic note

  @bots.group_review_owner_retry @bots.creation_models @bots @web-runtime @swift-pending
  Scenario: The owner retries a Group memory review without the unavailable full reply
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    When I create a Bot called "Writer" from the Bots page
    And I select a model for the Bot "Writer" to use for memory
    And I create a Group called "Editorial" with "Writer"
    And I post "再試行の試験：会議資料には版番号を書く。" to the Group
    Then the Group has the full saved reply
    And the first Group review failed without saving a note
    When I retry the review in the original memory for "Editorial" while the full reply is unavailable
    And I open all entries from the original memory summary
    Then the original Group memory shows the note from that post exactly once
    When I close the original memory dialog
    Then I am back at the original Group post

  @bots.tidy_card @bots.creation_models @bots @web-runtime @swift-pending
  Scenario: The original memory card shows and undoes the latest tidy
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    And the isolated Bot Runner offers "Fixture Haiku"
    When I create a Bot called "Editor" from the Bots page
    And I give the Bot "Editor" the expired note "期限が切れた作業予定"
    And I give the Bot "Editor" the note "変えない覚書"
    And I open the original Bot profile editor
    And I manage the memory from the original profile
    And I open all entries from the original memory summary
    Then the original memory entries include "期限が切れた作業予定"
    When I toggle the pin on the original note "期限が切れた作業予定"
    And the isolated Runner tidies the Bot "Editor" memory
    Then the original tidy card shows "Tidied: 0 merged, 0 moved, 1 archived"
    When I expand the original tidy card
    Then the original tidy card lists "期限が切れた作業予定"
    And the ordinary original memory list excludes "期限が切れた作業予定"
    When I undo the original tidy batch
    Then the ordinary original memory list includes "期限が切れた作業予定"
    And the ordinary original memory list includes "変えない覚書"
    And the original tidy card is gone

  @bots.memory_move @bots @web-runtime @swift-pending
  Scenario: Move an original Group note to Team memory and find it after a Runner restart
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    When I create a Bot called "Writer" from the Bots page
    And I give the Bot "Writer" the note "残しておく覚書"
    And I create a Group called "Editorial" with "Writer"
    And I post "見出し案をください" to the Group
    Then the Group has the full saved reply
    When I approve the Group's reply as a note
    And I open the Group's original memory
    And I open all entries from the original memory summary
    Then the original memory entries include "日本語の見出し案。"
    When I move the only original note to "Team memory"
    Then the ordinary original memory list excludes "日本語の見出し案。"
    When I close the original memory dialog
    And the isolated Bot Runner restarts
    Then the app is connected again
    And the moved note keeps its identity in Team memory and the Bot's own note still exists

  @bots.team_layer @bots.creation_models @bots @web-runtime @swift-pending
  Scenario: A Team note moves between the original resident and topic controls
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    And the isolated Bot Runner offers "Fixture Haiku"
    When I create a Bot called "Editor" from the Bots page
    And I give the workspace Team the note "短い見出しで書く"
    And I open the original Bot profile editor
    And I manage the memory from the original profile
    And I open all entries from the original memory summary
    Then the Team note "短い見出しで書く" shows "Only when needed"
    When I switch the Team layer for "短い見出しで書く"
    Then the Team note "短い見出しで書く" shows "Every conversation"
    When I close the original Bot profile editor
    And the isolated Bot Runner restarts
    Then the app is connected again
    When I open the original Bot profile editor
    And I manage the memory from the original profile
    And I open all entries from the original memory summary
    Then the Team note "短い見出しで書く" shows "Every conversation"
    When I switch the Team layer for "短い見出しで書く"
    Then the Team note "短い見出しで書く" shows "Only when needed"

  @bots.review_refresh @bots.creation_models @bots @web-runtime @swift-pending
  Scenario: A later memory review appears without refreshing the open review list
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    And the isolated Bot Runner offers "Fixture Haiku"
    When I create a Bot called "Reviewer" from the Bots page
    And I start a memory review for the first conversation of "Reviewer"
    And I open the Bot's Memory review tab
    Then the isolated Runner has stored the memory review proposal "レビュー試験用の覚書 8"
    And I see the memory review proposal "レビュー試験用の覚書 1"
    When I accept seven proposals through the isolated Runner
    And I accept the last memory review proposal from the app
    Then the review list shows the saved approval while the next model answer is held
    When I release the isolated Runner's next memory review answer
    Then I see the memory review proposal "追加の読み直しで見つかった規則"

  @bots.schedules @bots @swift-pending
  Scenario: Run a saved schedule in a new conversation with the same Bot
    Given the app is connected to an isolated Bot Runner
    When I create a Bot called "Editor" from the Bots page
    And I schedule a new Bot conversation saying "見出し案を送る"
    And I run the saved Bot schedule now
    Then the scheduled message ran in a new conversation with "Editor"

  @bots.original_schedule @bots @web-runtime @swift-pending
  Scenario: The original Group schedule editor saves seconds and a fixed interval across a Runner restart
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    When I create a Bot called "Editor" from the Bots page
    And I create a Group called "Editorial" with "Editor"
    And I open the original Scheduled Tasks for the Group
    And I add an original daily schedule at "08:25:37" in "Asia/Tokyo"
    And I pause the original schedule "Daily seconds"
    And I add an original schedule that repeats every 7 minutes
    Then the original schedule "Fixed interval" is active
    When I close the original Scheduled Tasks
    And the isolated Bot Runner restarts
    Then the app is connected again
    When I open the original Scheduled Tasks for the Group
    Then the original schedule "Daily seconds" is paused
    And the original schedule "Fixed interval" is active
    And both original schedules still name the same Group and retain their exact timing
    When the next scheduled run response is lost after acceptance
    And I run the original interval from its task row
    Then the task row shows the lost response
    When I run the original interval from its task row
    Then both requests used the same Run now operation and revision
    And the Group receives one scheduled input and its next interval is unchanged
    When I confirm deleting the original schedule "Fixed interval"
    Then the original Scheduled Tasks shows only "Daily seconds"

  @bots.worker @remote-threads @swift-pending
  Scenario: The owner opens a completed worker's result from the Bot conversation
    Given the app is connected to an isolated Bot Runner
    When I open the conversations for the worker's Bot
    And I ask "mac-mini" to do work for the Bot saying "見出しを確認してください"
    Then I can open the remote worker's saved Thread
    When I open the conversations for the worker's Bot
    And I open the worker requests for that conversation
    Then I can open the remote worker's saved Thread

  @bots.workspace_move @swift-pending
  Scenario: The owner chooses a destination and Project before starting a workspace move
    Given the app is connected to an isolated Bot Runner
    When I open the Bot workspace move
    And I choose "Studio Mac" as the Bot workspace destination
    Then I cannot move the workspace before choosing what to do with its Project
    When I assign the Bot workspace Project to "Editorial on Studio Mac"
    And I confirm the Bot workspace move
    Then I can see that the Bot workspace transfer is waiting for the destination
    When I cancel the Bot workspace transfer
    Then I can see that the Bot workspace transfer was cancelled

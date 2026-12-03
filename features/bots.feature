Feature: Bot workspace
  A Bot keeps notes the owner can see from each of its conversations.

  @bots.new_chat @bots.creation_models @bots @web-runtime @swift-pending
  Scenario: Start a conversation from the usual Bots add button
    Given the app is connected to an isolated Bot Runner
    When I open New Chat from the Bots add button
    Then New Chat has the recipient search, creation choices and message field

  @bots.new_chat @bots.creation_models @bots @swift-pending
  Scenario: Send to one exact Bot conversation without using its existing draft
    Given the app is connected to an isolated Bot Runner
    And Writer has two saved conversations for New Chat
    When I open the second Writer conversation with a draft
    And I use New Chat to send "日本語で見出しをください" to the second Writer conversation
    Then the exact Writer conversation has that message and reply and keeps its earlier draft

  @bots.new_chat @bots.creation_models @bots @swift-pending
  Scenario: Start a Group from New Chat with a first message
    Given the app is connected to an isolated Bot Runner
    And two Bots are available to start a Group from New Chat
    When I open New Chat from the Bots add button
    And I start a Group with Writer and 編集者 and the message "ここまで草稿"
    Then the Group conversation shows the member's reply
    And the new Group has both selected members and one copy of its first message

  @bots.new_chat @bots.creation_models @bots @web-runtime @swift-pending
  Scenario: Carry a proposed Bot name into the existing creation form and back
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    When I open New Chat from the Bots add button
    And I propose a Bot called "校正係" with the brief "短い見出しを作る"
    Then the existing New Bot form carries that name
    When I cancel the original Bot draft
    Then New Chat still offers to create the proposed Bot
    And there is no Bot named "校正係"

  @bots.workspace @bots.creation_models @bots @swift-pending
  Scenario: Switch between Bot and Group conversations from the same list
    Given the app is connected to an isolated Bot Runner
    When I create a Bot called "Chief" from the Bots page
    And I open a new Bot conversation
    And I type "ここまで草稿" in the composer
    And I remember the Chief conversation and its draft
    And I create a Bot called "Writer" from the Bots page
    And I open a new Bot conversation
    And I remember the Writer conversation
    And I create a Group called "Content & Code" with "Writer"
    And I choose "Chief" in the shared Bot list
    Then the same Chief conversation is open with its draft
    And the Bot conversation uses a compact composer and the right rail can open Highlights
    When I choose "Writer" in the shared Bot list
    Then the same Writer conversation is open
    When I choose "Content & Code" in the shared Bot list
    And I start a draft in the Group conversation
    And I choose "Chief" in the shared Bot list
    Then the same Chief conversation is open with its draft
    When I type "から見出し案をください" in the composer
    And I press Return
    Then the transcript shows my message "ここまで草稿から見出し案をください"
    And the transcript shows a reply starting "日本語の見出し案。"
    And I record the Bot workspace after the reply
    When I choose "Content & Code" in the shared Bot list
    When I click the Group's post button
    Then the Group conversation shows the member's reply

  @bots.workspace @bots.creation_models @bots @swift-pending
  Scenario: The shared list shows the appointed Chief and Groups of the open conversation's team
    Given the app is connected to an isolated Bot Runner
    When I create a Bot called "Chief" from the Bots page
    And I open a new Bot conversation
    And I type "ここまで草稿" in the composer
    And I remember the Chief conversation and its draft
    And I create a Bot called "Writer" from the Bots page
    And I create a Bot called "Reviewer" from the Bots page
    And I create a Bot called "Solo" from the Bots page
    And I open a new Bot conversation
    And I remember the Solo conversation
    And I choose "Chief" in the shared Bot list
    And I create the Bot team "Editorial"
    And I add "Chief" to the Bot team
    And I add "Writer" to the Bot team
    And I appoint "Chief" as the first Chief
    Then the appointed Chief has its own card above "Writer"
    When I choose "Chief" in the shared Bot list
    Then the same Chief conversation is open with its draft
    And the appointed Chief has its own card above "Writer"
    When I create a Group called "Draft Desk" on team "Editorial" with "Writer"
    And I create the Bot team "Review"
    And I add "Reviewer" to the Bot team
    And I create a Group called "Review Desk" on team "Review" with "Reviewer"
    And I choose "Chief" in the shared Bot list
    Then the same Chief conversation is open with its draft
    And the shared Bot list shows "Draft Desk" without "Review Desk"
    When I choose "Draft Desk" in the shared Bot list
    Then the Group's composer is open
    And the appointed Chief has its own card above "Writer"
    And the shared Bot list shows "Draft Desk" without "Review Desk"
    When I choose "Solo" in the shared Bot list
    Then the shared Bot list shows neither "Draft Desk" nor "Review Desk"

  @bots.chief_creation @bots.creation_models @bots @swift-pending
  Scenario: Chief creates two Bots and a Group after the owner approves them
    Given the app is connected to an isolated Bot Runner
    When I create a Bot called "Chief" from the Bots page
    And I open a new Bot conversation
    And I create the Bot team "Editorial"
    And I add "Chief" to the Bot team
    And I appoint "Chief" as the first Chief
    And I save the Chief's two allowed templates from Teams
    And I choose "Chief" in the shared Bot list
    And I pick "Ask before edits" from the "permission" menu
    And I ask this Chief to create Writer, Coder and Draft Desk
    And I allow each of the three Chief creations once
    Then the Chief shows the three saved results
    When I type "ここまで草稿" in the composer
    And I remember the Chief conversation and its draft
    And I choose "Writer" in the Chief's results
    And I open a new Bot conversation
    Then a first conversation for "Writer" is open
    When I choose "Chief" in the shared Bot list
    Then the same Chief conversation is open with its draft
    When I choose "Coder" in the Chief's results
    And I open a new Bot conversation
    Then a first conversation for "Coder" is open
    When I choose "Chief" in the shared Bot list
    Then the same Chief conversation is open with its draft
    When I choose "Draft Desk" in the Chief's results
    Then the Group's composer is open
    When I choose "Chief" in the shared Bot list
    Then the same Chief conversation is open with its draft

  @bots.chief_creation @bots.creation_models @bots @swift-pending
  Scenario: Denying the first Chief creation leaves the Team as it was
    Given the app is connected to an isolated Bot Runner
    When I create a Bot called "Chief" from the Bots page
    And I open a new Bot conversation
    And I create the Bot team "Editorial"
    And I add "Chief" to the Bot team
    And I appoint "Chief" as the first Chief
    And I save the Chief's two allowed templates from Teams
    And I choose "Chief" in the shared Bot list
    And I pick "Ask before edits" from the "permission" menu
    And I ask this Chief to create Writer, Coder and Draft Desk
    And I decline the first Chief creation
    Then there is no saved Chief creation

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

  @bots.memory_scope_controls @bots @web-runtime @swift-pending
  Scenario: A Bot note can be pinned, moved to Team memory, and used every conversation
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    When I create a Bot called "Editor" from the Bots page
    And I give the Bot "Editor" the note "Use a short headline"
    And I open the Bot's Conversations tab
    And I open a new Bot conversation
    And I open conversation Memory from the thread menu
    Then the private Memory page shows "Use a short headline"
    When I set the note's pin from its Memory row
    And I move the note to Team memory from its Memory row
    And I make the Team note available in every conversation
    Then Team memory shows the pinned note "Use a short headline" on every conversation
    When I close the conversation Memory dialog

  @bots.conversation_memory @bots @web-runtime @swift-pending
  Scenario: The second Bot conversation keeps its draft and keyboard after Memory closes
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    When I create a Bot called "編集者" from the Bots page
    And I open the Bot's Conversations tab
    And I open a new Bot conversation
    And I save a note from that conversation saying "見出しは短くする"
    And I open the Bot's Conversations tab
    And I open another Bot conversation
    Then the two Bot conversations have separate threads
    When I start a draft in the second Bot conversation
    And I open conversation Memory from the thread menu
    Then the private Memory page shows "見出しは短くする"
    When I open Open Anything over conversation Memory
    Then the Open Anything box is up
    When I press Escape
    Then the Open Anything box is down
    And the same conversation Memory dialog has the keyboard again
    When I close the conversation Memory dialog
    Then the same Bot conversation receives my next keystrokes in its draft

  @bots.conversation_memory @bots @web-runtime @swift-pending
  Scenario: Group Memory closes back to the same saved reply and message draft
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    When I create a Bot called "Writer" from the Bots page
    And I create a Group called "Editorial" with "Writer"
    And I post "見出し案をください" to the Group
    Then the Group has the full saved reply
    When I approve the Group's reply as a note
    And I start a draft in the Group conversation
    And I open conversation Memory from the Group details
    Then the private Memory page shows "日本語の見出し案。"
    When I close the conversation Memory dialog
    Then the Group has the full saved reply
    And the Group composer can post its original draft and my next keystrokes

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

  @bots.execution_settings @bots.creation_models @bots @web-runtime @swift-pending
  Scenario: An existing Bot uses its saved model and folder in a new conversation
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    And the isolated Bot Runner offers "Fixture Sonnet"
    And the isolated Runner has saved Bot "Settings editor"
    When I open the saved Bot "Settings editor" from the Bots workspace
    And I open the original Bot profile editor
    And I save "Fixture Sonnet" and High effort in the original Bot settings
    And I set the Bot working folder to a new fixture folder
    And I close the original Bot profile editor
    And I open the Bot's Conversations tab
    And I open a new Bot conversation
    Then the new Bot conversation uses Sonnet, High effort and the chosen folder
    When I send "Write a short headline"
    Then the transcript shows a reply starting "日本語の見出し案。"

  @bots.profile_management @bots @web-runtime @swift-pending
  Scenario: One Bot Settings panel changes access, sidebar, and privacy
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    And the isolated Runner has saved Bot "Profile editor"
    When I open the saved Bot "Profile editor" from the Bots workspace
    And I open the original Bot profile editor
    Then the original profile cards show the Bot "Profile editor"
    When I change permission, Pin and Hide in the original Bot settings
    And I make the Bot private from that same settings panel
    Then the Runner saved the settings and the private folder for "Profile editor"
    When I archive the Bot from that same settings panel
    Then the Runner kept the archived Bot settings for "Profile editor"
    And I close the original Bot profile editor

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

  @bots.profile_panel @bots @web-runtime @swift-pending
  Scenario: Bot settings stay visible when the main panel reuses its layout
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    And the isolated Runner has saved Bot "Editor"
    When I open the saved Bot "Editor" from the Bots workspace
    And I open the original Bot profile editor
    Then the original profile cards show the Bot "Editor"
    And Bot settings stay visible across shell redraws
    When I close the original Bot profile editor
    Then the old profile view cannot read the Bot

  @bots.profile_panel @bots.creation_models @bots @web-runtime @swift-pending
  Scenario: The original profile editor saves one Bot and its lease closes with the view
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    And the isolated Bot Runner offers "Fixture Sonnet"
    And the isolated Runner has saved Bot "別のBot"
    And the isolated Runner has saved Bot "編集者"
    When I open the saved Bot "編集者" from the Bots workspace
    And I record the avatar of "別のBot"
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
    And I open the original Bot profile editor
    And I save "Fixture Sonnet" and High effort in the original Bot settings
    Then the original memory card shows "1 entry"
    When I manage the memory from the original profile
    Then the original memory summary opens with its question field
    And the original memory summary includes "編集担当の覚書"
    When I ask the original memory dialog to remember "黄色い付箋も覚えて"
    Then the original memory reply includes "覚書に追加しました。"
    When I open all entries from the original memory summary
    Then the Bot's notes show "編集担当の覚書"
    And the Bot's notes show "黄色い付箋を使う。"
    And the Bot's notes do not show "別の覚書"
    And the old profile view cannot read the Bot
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

  @bots.sidebar @bots @swift-pending
  Scenario: Actionable Bot work borrows the Inbox and leaves it when answered
    Given the app is connected to an isolated Bot Runner
    And a normal Thread called "Team notes" has a saved reply
    When I open a quiet Bot conversation
    And the quiet Bot conversation starts a held reply
    Then the "Inbox" section lists "Team notes"
    And the current Bot conversation isn't in the person-facing sections
    When the held quiet Bot reply finishes
    Then the current Bot conversation isn't in the person-facing sections
    When a background task in the current Bot conversation asks before continuing
    Then the current Bot task is the actionable row in the Inbox
    When I click the current Bot task row
    Then an approval card asks to run "printf task-island-fixture"
    When I press "Allow"
    Then the current Bot task isn't in the person-facing sections
    When the current Bot task finishes after its approval
    Then the current Bot task isn't in the person-facing sections

  @bots.requests @bots @swift-pending
  Scenario: The original Bot conversation opens its saved request after a reconnect
    Given the app is connected to an isolated Bot Runner
    When I open a Bot conversation with a completed request
    And the isolated Bot Runner restarts
    Then the app is connected again
    When I open requests from the original Bot conversation
    And I read the saved Bot request result
    Then I see the full saved request result

  @bots.requests @bots @swift-pending
  Scenario: The original conversation reads a reply that arrived after cancellation
    Given the app is connected to an isolated Bot Runner
    When I open a Bot conversation with a delegated request still running
    And I open requests from the original Bot conversation
    And I cancel the running Bot request
    And I let the cancelled request finish
    And I refresh the Bot request list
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
    When I click "Threads" in the activity bar
    And I can return directly to its original conversation
    Then the activity bar's "Threads" button is lit

  @bots.tasks @bots @web-runtime @swift-pending
  Scenario: Settings, Memory and a task return to the same Bots workspace and draft
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    When I open a Bot conversation ready for a background task
    And I mark that thread as the first Bot conversation
    And I save a note from that conversation saying "見出しは短くする"
    And I open the Bot's Conversations tab
    And I open another Bot conversation
    Then the two Bot conversations have separate threads
    When I write a two-line draft for the daily Bot actions
    And I open memory from the current Bot conversation
    And I open the original Bot profile editor
    Then the original profile cards show the Bot "編集者"
    When I close the original Bot profile editor
    And I go back to the Bot conversation named "編集者"
    Then the second Bot conversation still has my daily draft
    When I open conversation Memory from the thread menu
    Then the private Memory page shows "見出しは短くする"
    When I close the conversation Memory dialog
    Then the second Bot conversation still has my daily draft
    When I prepare a background task in the second conversation of "編集者"
    And I start a background task from that conversation
    Then the second Bot conversation still has my daily draft
    And I open this Bot's background tasks
    And I read the saved background task result
    Then I see the full saved request result
    And I can open the background task's own thread
    And the background task stays in the Bots workspace
    And I can return directly to its original conversation
    And the second Bot conversation still has my daily draft
    When I add "、見出し案をください" and send the daily draft
    Then the exact two-line draft and its reply are saved once in the second conversation

  @bots.tasks @bots @web-runtime @swift-pending
  Scenario: The Task Island opens a result beside the original Bot conversation
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    When I open a Bot conversation ready for a background task
    And I start a background task from that conversation
    And I mark that thread as the first Bot conversation
    And I write a two-line draft for the daily Bot actions
    And I open the Task Island in the current Bot conversation
    And I open the finished task in the Task Island
    Then I read the full task reply alongside the same conversation
    When I close the conversation Task Island

  @bots.tasks @bots @web-runtime @swift-pending
  Scenario: The Task Island approves, sends a follow-up and stops without leaving the conversation
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    When I open a Bot conversation ready for a background task
    And I pick "Ask before edits" from the "permission" menu
    And I mark that thread as the first Bot conversation
    And I write a two-line draft for the daily Bot actions
    And I start a task that asks before continuing
    And I open the active Task Island in the current Bot conversation
    And I approve the task and send a follow-up from the Task Island
    Then I can stop the task from the Task Island
    When I close the conversation Task Island

  @bots.tasks @bots @web-runtime @swift-pending
  Scenario: The Group Task Island reads its member’s result without leaving the Group
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    When I create a Bot called "Writer" from the Bots page
    And I create a Group called "Editorial" with "Writer"
    And I post "Start a background title check." to the Group
    Then the Group has the full saved reply
    When I start a draft in the Group conversation
    And I read the background title check in the Group Task Island
    Then the Group has the full saved reply
    And the Group composer can post its original draft and my next keystrokes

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
  Scenario: Team creation saves the selected members and the owner can move a Chief first
    Given the app is connected to an isolated Bot Runner
    And the isolated Runner has saved Bot "Editor"
    And the isolated Runner has saved Bot "Writer"
    And the isolated Runner has saved Bot "Researcher"
    When I open the saved Bot "Editor" from the Bots workspace
    And I start a Team draft named "Discarded"
    And I select "Researcher" for the Team draft
    And I cancel the Team draft
    Then the isolated Runner still has no saved teams
    When I start a Team draft named "Editorial"
    And I select "Writer" for the Team draft
    And I select "Editor" for the Team draft
    And I save the Team draft
    Then the Team "Editorial" has saved members "Writer, Editor"
    When I add "Researcher" to the Bot team
    Then the Team "Editorial" has saved members "Writer, Editor, Researcher"
    When I remove "Researcher" from the Bot team
    Then the Team "Editorial" has saved members "Writer, Editor"
    When I appoint "Editor" as the first Chief
    And I add "Writer" as another Chief
    And I move "Writer" to the first Chief position
    Then the Team "Editorial" has Chiefs in saved order "Writer, Editor"

  @bots.teams @bots @swift-pending
  Scenario: Teams opened from a Bot thread shows the rest of the roster
    Given the app is connected to an isolated Bot Runner
    And an Editor thread and a Team with Chief Writer are saved
    When I search the threads for "Editor inbox thread"
    And I open the thread "Editor inbox thread"
    And I open the Editor Bot from the thread header
    And I open the Teams page
    Then I can edit the grants for Chief "Writer"
    When I start a Team draft named "Research"
    And I select "Researcher" for the Team draft
    And I save the Team draft
    Then the Team "Research" has saved members "Researcher"

  @bots.teams @bots @swift-pending
  Scenario: A Team draft exposes an archived selection after reconnect
    Given the app is connected to an isolated Bot Runner
    And the isolated Runner has saved Bot "Editor"
    And the isolated Runner has saved Bot "Writer"
    When I open the saved Bot "Editor" from the Bots workspace
    And I start a Team draft named "After reconnect"
    And I select "Editor" for the Team draft
    And I select "Writer" for the Team draft
    And another owner action archives "Editor"
    And the isolated Bot Runner restarts
    Then the app is connected again
    And the Team draft shows that "Editor" is no longer available
    And the Team draft cannot be saved with that selection
    When I deselect "Editor" from the Team draft
    And I save the Team draft
    Then the Team "After reconnect" has saved members "Writer"

  @bots.teams @bots @swift-pending
  Scenario: A Team draft can remove a Bot that joined another Team
    Given the app is connected to an isolated Bot Runner
    And the isolated Runner has saved Bot "Editor"
    And the isolated Runner has saved Bot "Writer"
    When I open the saved Bot "Editor" from the Bots workspace
    And I start a Team draft named "Editorial"
    And I select "Editor" for the Team draft
    And I select "Writer" for the Team draft
    And another owner action adds "Editor" to "Elsewhere"
    And I save the Team draft
    Then the Team draft shows that "Editor" is no longer available
    When I deselect "Editor" from the Team draft
    And I save the Team draft
    Then the Team "Editorial" has saved members "Writer"
    And the Team "Elsewhere" has saved members "Editor"

  @bots.chief_grants @bots @web-runtime @swift-pending
  Scenario: Team grants can be saved and reopened from its Chief card
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    When I create a Bot called "Editor" from the Bots page
    And I create a Bot called "Writer" from the Bots page
    And I create a Bot called "Unassigned" from the Bots page
    And I create the Bot team "Editorial"
    And I add "Editor" to the Bot team
    And I add "Writer" to the Bot team
    And I appoint "Editor" as the first Chief
    And I create a Group called "Draft Desk" on team "Editorial" with "Writer"
    And I open the grant card for Chief "Editor" on team "Editorial"
    And I allow the Chief to edit the role of "Writer" and manage "Draft Desk"
    Then the Runner has saved only the selected Chief grants
    When I close the Chief grant card
    And I reopen the grant card for Chief "Editor"
    Then the grant card still shows the saved Bot, field and Group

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

  @bots.group_optional_admin @bots @swift-pending
  Scenario: Clear and restore the administrator from Group settings
    Given the app is connected to an isolated Bot Runner
    When I create a Bot called "Writer" from the Bots page
    And I create a Group called "Editorial" with "Writer"
    And I change the Group administrator using "Clear admin"
    Then the Group has no administrator
    When I post "見出し案をください" to the Group
    Then the Group has the full saved reply
    When I change the Group administrator using "Make admin"
    Then "Writer" is the Group administrator again

  @bots.group_settings @bots.creation_models @bots @web-runtime @swift-pending
  Scenario: Group settings apply to its next conversation
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    And the isolated Bot Runner offers "Fixture Sonnet"
    And the isolated Runner has saved Bot "Writer"
    When I open the saved Bot "Writer" from the Bots workspace
    And I open the original Bot profile editor
    And I save "Fixture Sonnet" and High effort in the original Bot settings
    And I close the original Bot profile editor
    And I create a Group called "Editorial" with "Writer"
    And I enable automatic memory and save Group instructions "Use metric units." with a working folder
    And I post "Draft the dimensions." to the Group
    Then the Group has the full saved reply
    And the Group call used its saved settings
    And the Group shows its working update and keeps an automatic note

  @bots.group_roster_updates @bots @swift-pending
  Scenario: A saved Group rename appears in the open Bots list
    Given the app is connected to an isolated Bot Runner
    When I create a Bot called "Writer" from the Bots page
    And I open a new Bot conversation
    And I create a Group called "Editorial" with "Writer"
    And I choose "Writer" in the shared Bot list
    And I choose "Editorial" in the shared Bot list
    Then the Group's composer is open
    When I rename "Editorial" to "Draft Desk" from another owner connection
    When I choose "Draft Desk" in the shared Bot list
    Then the Group's composer is open
    And the shared Bot list shows "Draft Desk" without "Editorial"

  @bots.chief_group_actions @bots @swift-pending
  Scenario: Chief posts to a Group, adds a checklist item, and archives the Group after the owner approves
    Given the app is connected to an isolated Bot Runner
    And Chief has an owner grant for Draft Desk
    When I open the granted Chief conversation
    And I pick "Ask before edits" from the "permission" menu
    And I ask Chief to use "post_to_group" on Draft Desk and approve it
    When I choose "Draft Desk" in the shared Bot list
    Then the Group shows Chief's post and the Writer's reply
    When I choose "Chief" in the shared Bot list
    And I ask Chief to use "group_todo" on Draft Desk and approve it
    And I ask Chief to use "delete_group" on Draft Desk and approve it
    Then Draft Desk is archived with its post and checklist intact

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

  @bots.schedules @bots @swift-pending
  Scenario: Run a saved schedule in a new conversation with the same Bot
    Given the app is connected to an isolated Bot Runner
    When I create a Bot called "Editor" from the Bots page
    And I schedule a new Bot conversation saying "見出し案を送る"
    And I run the saved Bot schedule now
    Then the scheduled message ran in a new conversation with "Editor"

  @bots.roster_controls @bots @swift-pending
  Scenario: Pin a Bot, hide it and show it again from search
    Given the app is connected to an isolated Bot Runner
    When I create a Bot called "Writer" from the Bots page
    And I create a Bot called "Editor" from the Bots page
    And I choose "Pin" from the roster row for "Writer"
    Then the Runner has saved "Writer" as pinned
    When I choose "Hide from list" from the roster row for "Writer"
    Then the Bots list does not show "Writer"
    When I search the Bots list for "wri"
    Then the Bots list does not show "Editor"
    When I open "Writer" from the roster search and close search
    Then the Runner has saved "Writer" as visible
    And the Bots list shows "Writer" and "Editor" again

  @bots.roster_controls @bots @swift-pending
  Scenario: Find a hidden Bot without knowing its name
    Given the app is connected to an isolated Bot Runner
    When I create a Bot called "Writer" from the Bots page
    And I create a Bot called "Editor" from the Bots page
    And I choose "Hide from list" from the roster row for "Writer"
    Then the Bots list does not show "Writer"
    When I show hidden Bots and Groups
    Then the Bots list shows "Writer" and "Editor" again
    When I choose "Show in list" from the roster row for "Writer"
    Then the Runner has saved "Writer" as visible

  @bots.roster_controls @bots @swift-pending
  Scenario: Find a hidden Group from a member's shared Bots list
    Given the app is connected to an isolated Bot Runner
    When I create a Bot called "Writer" from the Bots page
    And I open a new Bot conversation
    And I create a Group called "Editorial" with "Writer"
    And I choose "Writer" in the shared Bot list
    And I choose "Hide from list" from the roster row for "Editorial"
    Then the Bots list does not show "Editorial"
    When I show hidden Bots and Groups
    Then the Bots list shows "Writer" and "Editorial" again
    When I choose "Show in list" from the roster row for "Editorial"
    Then the Runner has saved Group "Editorial" as visible

  @bots.roster_controls @bots @swift-pending
  Scenario: The Bots list shows a task while it runs and clears the count when it ends
    Given the app is connected to an isolated Bot Runner
    When I open a Bot conversation ready for a background task
    And I open the shared Bots list from the activity bar
    And I choose "編集者" in the shared Bot list
    Then the Bots list counts a running task for "編集者" until it finishes

  @bots.roster_controls @bots @swift-pending
  Scenario: A Group task counts on the Group row and leaves the member's count alone
    Given the app is connected to an isolated Bot Runner
    When I create a Bot called "Writer" from the Bots page
    And I create a Group called "Editorial" with "Writer"
    And I hold the Group background task reply
    And I post "Start a background title check." to the Group
    Then the Bots list counts the running task for Group "Editorial" and excludes it from "Writer"

  @bots.schedules @bots @swift-pending
  Scenario: Open the schedule editor from the conversation and return to the same draft
    Given the app is connected to an isolated Bot Runner
    When I create a Bot called "Editor" from the Bots page
    And I open the Bot's Conversations tab
    And I open a new Bot conversation
    And I write a two-line draft for the daily Bot actions
    And I schedule this Bot conversation saying "Send the summary"
    Then the schedule belongs to the same Bot conversation and the draft is still open


  @bots.schedules @bots @web-runtime @swift-pending
  Scenario: Open and pause a Bot reservation from the original workspace schedule list
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    And the isolated Runner has saved Bot "Editor"
    When I open the original workspace schedule list
    And I create and pause a reservation for the workspace Bot
    Then the paused reservation starts a new conversation with "Editor"

  @bots.schedules @bots @web-runtime @swift-pending
  Scenario: The workspace list creates and manages an elapsed interval
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    And the isolated Runner has saved Bot "Editor"
    When I open the original workspace schedule list
    And I create a reservation that repeats every seven minutes
    Then the saved reservation has the workspace Bot as its destination
    When I reopen the workspace list for the elapsed reservation
    And I edit, pause and delete the elapsed reservation
    Then the elapsed reservation is removed from the Runner

  @bots.schedules @panel.list @bots @web-runtime @swift-pending
  Scenario: A Patch list row opens its Bot conversation's reservation list
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    And a patch links each thread to its Bot schedules
    When I create a Bot called "Editor" from the Bots page
    And I open the Bot's Conversations tab
    And I open a new Bot conversation
    And I show the "threadbear.patches" section of the pane
    When I trust the patch "links"
    And I show the "links.bot-schedules" section of the pane
    And I follow the list row "Scheduled tasks"
    Then the original conversation schedule panel is open

  @bots.schedules @bots @web-runtime @swift-pending
  Scenario: A Bot conversation shows its own elapsed reservation
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    When I create a Bot called "Editor" from the Bots page
    And I open the Bot's Conversations tab
    And I open a new Bot conversation
    And I open the original conversation schedule panel
    And I create a reservation that repeats every seven minutes
    Then the saved reservation belongs to the current Bot conversation

  @bots.schedules @bots @web-runtime @swift-pending
  Scenario: A Group conversation shows its own elapsed reservation
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    And the isolated Runner has saved Bot "Writer"
    When I open the saved Bot "Writer" from the Bots workspace
    And I create a Group called "Editorial" with "Writer"
    And I start a draft in the Group conversation
    And I open the original conversation schedule panel
    And I create a reservation that repeats every seven minutes
    Then the saved reservation belongs to the Group

  @bots.schedules @bots @web-runtime @settings.language @swift-pending
  Scenario: The Japanese schedule form shows the Runner time zone in Japanese
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    And the isolated Runner has saved Bot "Editor"
    When I open Settings
    And I choose Japanese as the desktop language
    Then the Settings title is "一般" in "ja"
    When I open the original workspace schedule list in Japanese
    Then the daily reservation form shows the Japanese Runner time zone

  @bots.tasks @bots @settings.language @swift-pending
  Scenario: Bot task management shows the native task controls in Japanese
    Given the app is connected to an isolated Bot Runner
    When I open a Bot conversation ready for a background task
    And I open this Bot's background tasks
    And I open Settings
    And I choose Japanese as the desktop language
    Then the Settings title is "一般" in "ja"
    And the Bot task controls are available in Japanese

  @bots.schedules @bots @web-runtime @swift-pending
  Scenario: The Bot conversation keeps its draft while its original schedule is created, edited and paused
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    When I create a Bot called "Editor" from the Bots page
    And I open the Bot's Conversations tab
    And I open a new Bot conversation
    And I write a two-line draft for the daily Bot actions
    And I open the original conversation schedule panel
    And I create, rename and pause a schedule in the conversation panel
    Then the paused schedule and the draft still belong to this Bot conversation

  @bots.schedules @bots @web-runtime @swift-pending
  Scenario: The Group has its own original schedule card and retains its composer
    Given the app is connected to an isolated Bot Runner
    And the web runtime is installed
    And the isolated Runner has saved Bot "Writer"
    When I open the saved Bot "Writer" from the Bots workspace
    And I create a Group called "Editorial" with "Writer"
    And I start a draft in the Group conversation
    And I open the original conversation schedule panel
    And I create, rename and pause a schedule in the conversation panel
    Then the paused schedule belongs to the Group "Editorial"
    And the Group composer can post its original draft and my next keystrokes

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

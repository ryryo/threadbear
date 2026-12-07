# Runner protocol: Bots

Part of the runner protocol. [docs/protocol.md](../protocol.md) has the rules for all of it and which file each section is in.

## Bot conversations

Bot conversations keep an internal `botLink` on the persisted Thread record
with `botId` and `conversationId`. The Bot workspace reserves the conversation
and Thread IDs before saving the Thread. A retry confirms that same link if the
Thread was already saved. The Thread owns its native CLI session ID and events.
`threads.create` does not accept a Bot link from a client.
Fresh sessions receive the Bot settings and current notes with their startup
instructions. A live or resumed session receives changes before the next normal
message. The Runner tracks the context it sent and retries it if sending fails
or the turn fails to complete.
Inputs queued on a Bot conversation carry `botInput` with an input `id` and
`conversationId`. The same fields go into `user.message`, including when an
input joins a turn already running. The Runner flushes that event before
dispatching the input to the CLI. The turn ID still identifies the whole turn.
`botInput.source` records the authenticated owner or thread for a direct RPC,
the runner, phone or schedule for a tagged delivery, or `unknown` when the
internal caller supplies no verified source. Text and caller-supplied RPC
fields cannot name that source.

On the owning Runner with its updated supervisor running, the local owner can call
`bots.list`, `bots.get`, `bots.create`, `bots.update` and `bots.archive`.
`bots.get` returns the Bot and its conversation links. Settings edits and archive
require the revision the editor began with. An archived Bot's settings and
history stay readable. `bots.conversations.create` takes `botId` and
`operationId` and returns the persisted conversation link and its `thread`
summary. A local `ThreadSummary` may carry `botLink` so the conversation header
can open the Bot page. `bots.memory.read`,
`bots.memory.search`, `bots.memory.add`, `bots.memory.edit`, `bots.memory.remove`, `bots.memory.history`
and `bots.memory.restore` take `botId` and `threadId`; the thread must belong to
that Bot. Edit and remove take `entryId`, restore takes the history `changeId`,
and history returns up to 50 changes, newest first, with a `more` cursor.

`bots.status` advertises `profilePanel` when the owning Runner can edit the
Bot profile. A local authenticated GPUI connection may call
`bots.profilePanel.open` with the selected `botId`. It receives an `id` and
a loopback URL, with the short-lived capability in the URL fragment. The
panel reads only the selected profile and sends one of `name`, `role` or
`instructions` with its displayed `expectedRevision`. The panel uses the
same profile revision check as `bots.update`. Switching Bots or closing
the view sends `bots.profilePanel.close` with that `id`. Disconnecting or
opening another profile also invalidates the old capability. Its memory
card reads the selected Bot's own note count. **Manage** opens the original
memory summary and composer in the same view. The Runner uses the Bot's saved
login and model through the existing review queue. It reads only that Bot's
own memory and its team, and only its own memory for a Private Bot. It checks
ownership, the selected Bot and memory revisions again before delivering a
reply or applying an update. The local request ID deduplicates retries for the
open view. A refresh keeps the last successful summary and its timestamp while
its original notes still match the authorized sources. Changes to its model,
permission to read its sources or the scope's permanent-erasure record invalidate
that result. A late model reply must still match the exact input and the open view.
An unsuccessful refresh leaves a retry action. Polling does not retry the same
failed input. Neither the generated summary nor the answer is saved to disk.

The full Settings panel is advertised as `profileManagement` in
`bots.status`. An app that can run it opts in with `management: true`
when opening the selected Bot. Its management routes use the same
lease and expected revision for the working folder, permission limit,
list flags and archive. To choose a working or private folder, the
page asks the Runner to send `bots.profilePanel.folder` only to the
desktop that opened it. The desktop opens its normal folder dialog and
answers `bots.profilePanel.folderChoice` with the lease ID, request ID
and selected path or null. The browser cannot supply that path. The
Runner checks the original owner connection, lease and Bot revision
again before calling the same settings methods as the native editor.
Closing the panel, cancelling the dialog or disconnecting while choosing
a folder leaves the setting unchanged.

When `bots.status` advertises `groupSettingsPanel`, the local owner desktop
can open `bots.profilePanel.open { groupSettings: { groupId, details } }`.
The settings and overview are bound to that Group and workspace, with the
same owner connection and short-lived loopback capability as the Bot profile.
The panel reads the active Group and only the eligible Bots from its team.
The overview reads the current member activity and the shared checklist.
Saving a card requires the displayed Group revision and uses the existing
Group update, list flags and archive rules. The selected Group does not
change when the caller edits the request body.

For a Group folder the desktop receives `bots.profilePanel.folder` with
`groupId` and `purpose: "work"`. A folder path can come only from the same
owner desktop's matching `folderChoice`. Clearing the folder uses null and
returns to each member's own folder. The panel can ask its owner desktop to
open the active Group's memory or a current member's chat using
`bots.profilePanel.groupNavigate`. The desktop checks the active view and
connection before opening either destination.

The summary dialog reads the visible entries with `entries: true` on
`/api/memory-view` and the latest history on `/api/memory-history`. The
Runner resolves the scopes from the same open profile. History requires
the page context from the memory view to check the Bot and Team selection.
The browser may supply a history cursor and its read revision to request
another page.
That revision belongs to this panel and accounts for each visible scope's
journal head and most recent erasure. A changed revision requires a fresh
read. The panel distinguishes undo records from the changes they undo.
History omits erasure receipts and their removed content.
A personal conversation's memory can also show its pending review proposals.
The local owner lease advertises `pendingReview` on `/api/conversation-memory`.
On the same origin, `POST /api/memory-proposals` lists pending proposals with
`action: "list"` or records `action: "decide"` with a report ID, proposal index,
operation ID and accept or reject decision. Accepted text may be edited.
The lease fixes the Bot and Thread. Decisions use the existing Runner review
and journal rules.
When entries are requested, `/api/memory-view` includes the latest visible tidy
with its counts, up to 20 changed entries, scope, journal ID and current scope
revision. The dialog uses the regular Undo mutation to restore the batch.
An undone batch no longer appears. The preview uses the journal snapshots
already subject to permanent erasure.
`/api/memory-change` accepts the selected scope label, an entry or change
identifier, the displayed scope revision, the page context and an
operation ID for Remove or Undo. The Runner resolves the scope from the
current panel. The same accepted request returns its saved receipt
without another write. A different use of the ID or an outdated scope
revision is refused. An undo record cannot itself be undone here.
The native memory editor sends `bots.profilePanel.memory` with the capability `id` and `botId`
only to the desktop connection that opened it. The desktop matches both
against the open view before switching to that Bot's Memory tab. The panel
can also update that Bot's avatar or color using the same profile revision.
It keeps the character's original defaults and lets the owner reset either
appearance field with `null`. Uploaded photos are validated as bounded raster
data. Its Library can list a page, import a batch of raster photos, or remove
one content ID through the same local connection. The library stays on this
Runner. A Bot adopting a photo keeps its own copy, so removing the library
entry leaves that Bot's appearance intact. The panel link does not enter
the Thread, Highlights or the project's patch summary.

Bot RPCs require the owner's credential. A Thread key cannot use them at any
permission level.

For the native roster, `bots.list` and `bots.get` accept `includeRosterMarks`.
When true, each returned Bot includes a static `rosterMark` with a `light`
SVG and, when the color changes with the theme, a `dark` SVG. The Bot's
existing `avatar.image` takes priority when it is a drawable raster image.

`bots.status` advertises `rosterFlags` when the owning Runner is ready to save
roster preferences. `bots.roster.flags` takes `target: { kind: "bot" | "group",
id }`, `expectedRevision`, and `flags: { pinned?, hidden? }`. The write uses the
revision of the selected Bot or Group and returns its updated row as `bot` or
`group`. Pin and Hide affect the desktop list. A hidden row remains searchable,
and selecting it shows it in the list again. Chiefs remain visible.

### Memory in a Bot or Group conversation

The owner desktop uses the same Memory dialog from the current conversation
and from a Bot profile. Runners that offer conversation Memory advertise
`memoryPanel` in `bots.status` for Bot conversations and `groupMemoryPanel`
for Groups. The desktop keeps the existing details entry
when the capability is absent.

The local owner desktop can open conversation Memory with
`bots.profilePanel.open` and one of these targets:

- `{ botMemory: { botId, conversationId, threadId } }` opens the memory of the
  Bot in that saved conversation. The Runner matches the three IDs against
  its current Bot roster and owned Thread before allowing the view.
- `{ groupMemory: { groupId } }` opens the selected Group’s own memory.
- `{ groupMemory: { groupId, memberBotId } }` opens a current member’s memory
  from that Group. The Runner checks the member against the same live Group
  and its Team. The member’s scope is the same as in that Bot’s Memory view.
  The Group remains the active conversation.

Each response contains an `id` and a local URL with a capability in its
fragment. The view stays inside the desktop and the URL is kept out of
threads, browser tabs, and activity logs. A conversation view has its own
lease, separate from profile editing and Bot creation. The same connection
closes it with `bots.profilePanel.close { id }`. Requests check the target
and original connection again before reading or saving. Leaving the
conversation, closing the view, or disconnecting invalidates the lease.
The desktop keeps the original composer and returns its focus when closing
the view from the same conversation.

### Bot memory update notifications

A new `bot_remember` add to the Bot's own memory or its active Group sends
`bots.memory.updated` after the new note is saved. Its parameters are
`{ target: { kind: "bot" | "group", id }, at }`, where `at` is the
Runner's current time in Unix milliseconds. It is delivered only to
authenticated local owner desktop connections. It contains no note text,
Thread ID, or file path. A manual owner edit, rejected write, or replay of
the same already saved operation does not emit another update.

### Creation with an initial conversation

The local owner desktop can request a creation view with
`bots.profilePanel.open { create: true }`. When opened from New Chat the
request can also carry `start: { name, brief }` for the form's initial name
and brief if `bots.status` advertises `createPanelStart`. The catalog on that lease returns this draft. It does not create a
Bot or run its greeting until the normal creation submission succeeds.
This is a different lease from a
Bot's edit view. It can read a creation catalog and submit one draft at a time
on the loopback origin, and use the existing local photo library. It cannot
read or edit any existing Bot. Closing it or dropping the owner connection
revokes the lease. Model references are bound to the catalog and do not let the
page name a login. The original New Bot form submits to its owning Runner.
The desktop connection that opened it receives `bots.profilePanel.creation`
with the lease ID, operation ID and the result on success. After opening the
saved Bot, the desktop can use `bots.profilePanel.close` with the lease ID and
`acknowledgedCreation` to clear the pending receipt. Closing without that
acknowledgement leaves the receipt available on the next owner creation view.
The catalog names its outstanding creation, and the view can resume it
without resubmitting the old model choices. A close from the form sends the
same notification with the lease ID only. Other connections receive neither.
The requested name, appearance, and selected login, model and effort are
checked before reserving a Bot and its first conversation. An omitted effort
inherits the Runner default; an explicit null uses the model's own default.
An unavailable explicit selection fails with the draft intact. A Bot made
without a usable model starts with its greeting held.

The Runner reserves the name, Bot ID, conversation ID, Thread ID and session
ID in the Bot workspace. The Thread is staged without running a model or
changing the default login. Until publication it cannot appear in the
roster, Thread lists, search, Projects, relay or device projections or
accept messages. The roster atomically commits the Bot, conversation link
and receipt. A restart completes the same publication using the stored
identity. A workspace with a reservation cannot be transferred. The
supervisor that owns the workspace must support the reservation format
before the first write.

A retry after a dropped result or restart uses the original operation ID.
An already accepted operation is checked before validating a new name or
model selection. The same input returns the same Bot and conversation IDs;
different input using the same ID is a conflict. If the Runner has accepted
the reservation but cannot yet return its result, the form receives HTTP 503
and retains the original submission for retry. The first conversation holds
the original DS-Bot greeting, including the supplied brief and interface
language. The Runner admits it after publication using the existing Thread
queue. When no model is selected, or the selected login cannot start work,
the greeting waits. A user message admitted while it waits takes priority.
An explicit send in the initial conversation can use the last served model
or a verified default when the selected model has been retired. Without a
selection, it uses a verified default. Both stay on the conversation's usable
login, keep the saved model and omit any effort the temporary model does not
support. An explicitly selected local CLI stays selected for repair. When the
Runner cannot verify a temporary model, it rejects the send before admitting
the message. The desktop retains the original draft for model selection.
The owner can read `bots.conversations.initialModel` with `botId`,
`conversationId` and `threadId` to get the state of the model card for the
initial conversation. `bots.conversations.chooseInitialModel` additionally
takes the returned `epoch`, Bot `revision`, catalog `generation`, the chosen
`modelRef` and an `operationId`. The Runner returns the same receipt
for the same selection. The Bot's model and receipt are written together;
the initial Thread stores that selection and its operation ID together.
Dispatch and workspace transfer wait for the selection to finish. Once
applied, the receipt does not reapply the initial choice over later Thread
settings. A reopened conversation can call
`bots.conversations.resumeInitialModel` with the target, epoch and pending
operation ID returned by the card. It can only finish that saved selection.
Model references do not grant access to other Bot controls.
The current owning Runner checks the committed creation receipt and its
supervisor again before releasing a pending greeting.
The greeting has one stable input ID. Recovery checks both the saved queue
and the Thread log before it can start the same input again. An attempt
stopped before the model did work by an authentication or usage failure
keeps the same input. A retry has a new turn ID and reuses its original
transcript message via `turn.started.kickoffInputSeq`. A confirmed sign-in
can release an authentication hold.
A sign-in alone does not release a usage hold.
The local owner can call `bots.conversations.retryKickoff` with `botId`,
`conversationId`, `threadId` and `failedTurnId` after fixing an authentication
or usage failure. The Runner verifies the original creation receipt and its
current authority over that exact conversation. The action resumes the same
greeting input and returns `{turnId}`. Repeating the same failed turn's action
returns the accepted retry's turn ID, including after a restart. A later failure
has a separate action. An unfinished, ambiguous or superseded attempt cannot be
retried through an older card. A Thread key, relay and paired device cannot use
this action. If the user writes before the accepted retry starts, their message
takes priority and the retry's receipt remains readable without dispatch. After
a workspace move, only the current owner on the destination Runner can resume
the same saved failure.
Before passing the greeting to the CLI the Runner records dispatch. A crash
before that record can retry safely. With dispatch recorded, recovery uses
the ordinary interrupted-turn handling instead of automatically sending
the original greeting again.

The greeting prompt is model input. Native clients receive a `bot.kickoff`
event with the original sequence, timestamp and turn ID, without the prompt.
It draws no transcript row. The Web, relay and iPhone message projection
omits that input entirely. The Bot's replies are ordinary transcript rows.

`bots.status` reports whether the owner can open the local Bot workspace and,
when unavailable, gives a reason. Bot conversations stay on the workspace's
owning Runner. A local copy of real threads keeps them as a read-only transcript.
`bots.settings.conversationModel` takes a Bot revision and `threadId`.
When given a linked conversation, its login, model and effort
become the Bot's defaults for new conversations. A null `threadId` restores
the Runner defaults. Existing conversations retain their own settings.

The local owner profile lease also exposes `GET /api/execution` and
`PATCH /api/execution`. The view contains the same opaque model choices and
catalog generation as the create form. A save takes `expectedRevision`,
`generation`, `model` and optional `effort`. A null model restores Runner
defaults. A null effort uses the selected model's default. The reply includes
the updated public profile and execution view. Login IDs stay on the Runner.

The owner-only `bots.settings.workFolder` takes a Bot ID, the expected revision
and a local `folder` or null for the default. The owning Runner checks that
the directory exists and is available for ordinary Bot work. A Private Bot
keeps its dedicated folder. `bots.get` advertises `capabilities.workFolder`
for the native folder chooser. The chosen model, effort and working folder
are defaults for new conversations. The settings save does not move a
conversation or change an active session.

The owner-only `bots.duplicate` takes `botId`, `expectedRevision` and an
`operationId`. It creates a fresh Bot with DS-Bot’s copy naming and profile
rules. A saved receipt makes the same operation safe to retry after a reply
or restart. Private Bots cannot be copied. The copy has its own conversation,
memory and permissions. An unavailable login or model and a missing folder
fall back to the Runner’s usual defaults. An explicitly selected model default
effort stays a model default for a new conversation.
`bots.status` advertises `rosterOperations` when the active Runner supports
copying Bots and attaching existing Threads.

The owner-only `bots.conversations.attach` takes `botId`, `expectedRevision`,
`threadId` and an `operationId`. It associates an idle, local Thread that has
no previous Bot link with an active non-Private Bot. The Thread must already
fit the Bot’s login, model, permission ceiling and folder restrictions. The
Runner reserves the identity before saving the link in the ThreadStore.
Repeating the operation completes the same reserved link. It retains the
original transcript and CLI session settings. Copy receipts and attachment
reservations require Bot data format 11. The recorded copies and attached
links use workspace envelope version 3 when they move.

## Bot memory review and visibility

If one review answer yields more than eight valid proposals, the Runner
keeps them in order across additional pending cards. The source and cursor
are saved with all these cards in one checkpoint. One answer's usage and
rejected count are recorded once.

In the same running Runner, if the owner settles a full automatic review
and accepts at least eight proposals that change memory, the review can
read the same authenticated message range again using the updated memory.
The Runner verifies the original input, erasure state and model binding
before requesting the next review. Its proposals still need owner approval.
The first range can be read at most six times, and subsequent ranges at
most five times. A restart leaves any saved proposals available for
explicit review. An unfinished automatic reread is not resumed.

The Runner identifies the author of a review input from the persisted
`botInput.source`, matched to the conversation. Only a new authenticated owner
message can start an automatic review. The review can include the Bot's reply
for context. It ignores quoted text, fenced blocks and tool events. The review
records the source conversation and event sequence range with its result. The
owner must enable automatic review for each Bot, and reviews use that Bot's
selected model and account. An unsupported binding leaves review unavailable.
The cursor and corresponding outcome are one durable checkpoint. A failed
read, model call or save can retry that range. A malformed reply advances the
checkpoint with a diagnostic code and retains no raw answer. A result with
proposed changes waits for the owner to decide. Its evidence includes the
Thread, conversation, Bot settings revision, model and sequence range.
`bots.settings.automaticReview` takes `botId`, `expectedRevision`, `operationId`
and `enabled`.
`bots.reviews.list` takes `botId` and a linked `threadId`; `bots.reviews.reject`
also takes `reportId`, zero-based `index` and `operationId`. These methods are
local owner operations, with the same authentication as the Bot settings.
`bots.reviews.approve` takes the same IDs as reject and accepts optional
replacement `text` for an add or edit. The Runner checks that the previous
note still matches and is unpinned at the time of the write. It records the
decision, source and operation ID in memory history and can recover the
decision after a restart if the history write completed first.
`bots.reviews.retry` takes `botId`, `threadId`, `reportId` and `operationId`
to review the same event range again with the Bot's current binding. It adds
a report linked to the previous one and leaves the automatic cursor alone.

Memory access uses the actor established by the Runner and current scope
membership. A Bot's own scope, a team, a group and a project are distinct
scopes. A shared Bot's notes require an explicit same-team read or grant.
Project access requires both the active conversation's project and a grant.
Group access requires current membership and must be in the group's context.
`bots.memory.scopes` lists available scope IDs and labels for the owner.
`bots.memory.scope.read`, `.search`, `.add`, `.edit`, `.remove`, `.history`
and `.restore` take `{ scope: { kind, id } }` along with the corresponding
entry, query or change fields. The owning Runner resolves the scope IDs.
The initial shared team is the Bot workspace. Project IDs resolve against
Threadbear Projects. Each scope has its own notes and change journal.
Scope reads report the current `revision`. Scope writes require that revision
as `expectedRevision` and an `operationId`. Repeating an accepted operation
returns its recorded result. A different payload with that ID or a stale
revision is refused before touching any notes.
`bots.memory.scope.tidy` uses a Bot's selected login and model for a changed
scope. It takes the scope write fields and `botId`. It reports merged, moved
and retired counts. Pinned notes are out of scope. The journal retains the
affected files and can undo the batch if none of those files has changed.
`bots.settings.automaticTidy` uses the same settings fields as automatic
review. When enabled, accepting a new proposal queues a tidy for that Bot's
changed scope. It shares the Runner's single model queue with reviews.

Private conversations and their notes are owner-local. Thread RPC and agent
tools enforce visibility at each read, including filtered lists and searches,
and before replaying or sending another live event to a subscriber. The same
restriction holds for archived Bot data. A private conversation must stay out
of the synchronization projection and notifications. Thread keys cannot
change those rules. Private protects these Runner interfaces. It does not
provide filesystem isolation from another process using the same OS account.

`bots.settings.privacy` takes `botId`, `expectedRevision`, `operationId` and an
existing dedicated `folder`. It rejects overlapping work folders,
including filesystem aliases. The Runner writes the new data format marker
before saving Private state. New conversations and their child threads keep
the Private identity on disk from creation, including after archive.
Converting a Bot with existing conversations requires all affected threads
to be stopped. It records a pending conversion and blocks further sync and
execution before changing the folders. It reports success after the old
mirror rows and their sidebar entries have been withdrawn. If the backend's
mirror capability is unconfirmed, the Runner waits for a positive legacy probe
when one is in flight; otherwise it fails the conversion with a usable error
rather than reporting Private while the public rows may still exist. The same
operation can resume a pending conversion after an interruption or a failed
withdrawal.
An agent's `send_message` from a Private Bot to a local ordinary thread
requires a one-use approval card. The card carries the destination thread
ID, the entire text and its SHA-256 hash. Approval is local and owner-only.
If the destination changes or the sender loses its Private context while
the card is open, the message is not delivered.

## Requests between Bot conversations

The owning Runner resolves a Bot's recipient conversation when it accepts
a request. It keeps that conversation and Thread ID on the receipt. A retry
keeps the same recipient even if a different conversation is selected later.
The caller identity and source conversation come from its authenticated
Thread, never from the message or tool arguments. A name and a fingerprint
of the requested payload identify the same delivery within that conversation.
Reusing the name for different words or a different destination is refused.

An updated `bots.status` includes `requests` when the Runner can accept
requests. The originating conversation can open its request list directly.
Owner-only `bots.requests.send` accepts the originating `threadId`, recipient
`botId`, optional recipient `conversationId`, `name`, `text` and a `when`
of `queue` or `now`. The receipt returns `requestId`, `threadId`, `turnId`
and the effective `when`. An unavailable steer becomes a queued message.
Only the Runner can put `requestId` and its role on `botInput`. A queued
request is saved in the recipient's Thread record before starting its CLI.
An input joining an existing turn has a flushed `user.message` receipt
with that ID before it reaches the CLI. Both use the same existing
permission checks as a message from one Thread to another, including its
saved ceiling when the input leaves the queue.

`bots.requests.list` uses the originating `threadId`. `bots.requests.get`
takes that ID and `requestId`. The request includes its source, destination,
state and revision. `bots.requests.cancel` takes these IDs and
`expectedRevision`. The durable cancellation stops queued input and
prevents later returns, including if the recipient is in a turn that is
doing other work. It does not stop unrelated work in that turn.
If the recipient subsequently completes that request, the same original
conversation can read its reply through `bots.requests.get`.
`bots.requests.list` may include `lateResultAvailable: true` on the request row
so the app can offer the result. Reading it does not deliver it to the Bot.
When `bots.status` reports `requestAbandonment`, the owner can call
`bots.requests.abandon` with the same IDs and revision for a child of a waiting
Bot request. It records that single child as `abandoned` and queues one
no-reply result to the parent’s original conversation. Other children still
have to finish. An already running turn can finish, while any queued input
for the abandoned child is dropped. A late answer remains readable through `bots.requests.get`
and does not queue another result. Saving this state requires Bot data
format 10. Its workspace transfer uses envelope version 2 so an unsupported
target cannot stage or claim it.

A memory journal with a permanent-erasure record requires Bot data format 11
and uses workspace envelope version 3. The receiver must protect format 11
before saving the pack or recording a claim. An interrupted journal rewrite must
be recovered before it can travel with the workspace.
Bot creation reserves its first Thread using data format 12. Published creation
receipts travel in workspace envelope version 4. The receiver must protect
format 12 before accepting that envelope. Unfinished creations stay at the
source until they are recovered.
`bots.requests.retry` takes the same fields and reconciles delivery state.
`bots.requests.rerun` takes those fields, a new or edited `text` and an
`operationId`. The owner creates a new attempt linked by `rerunOf` to the
failed, cancelled or unconfirmed request. It keeps the exact recipient and
origin. Repeating the operation returns the new attempt's previous receipt.

The Runner resolves the parent link from the current authenticated Bot
input. It rejects work addressed to the same Bot or an ancestor, and
bounds the depth and the total number of children in each request tree.
When a recipient delegates further, its original request waits for those
results and for the recipient's continuation. Cancelling a request suppresses
new inputs and replies for its descendants.
A result goes to the exact original conversation. Its ID belongs to the
original request, so two requests in one failed turn keep separate returns.
The full result stays in the recipient Thread's saved events. A request
also keeps a preview and the event reference. If the event is unavailable
the owner can still read the preview with its incomplete status.
On recovery the Runner checks the queued input, the saved event and the
reply receipt before deciding whether it has any delivery left to do.
Missing evidence of an input which could have run leaves it uncertain.
No recovery or retry automatically creates a second run of it.

Reply delivery uses the same conversation visibility and access checks.
An archived or inaccessible source retains the request result for the
owner to inspect. It is not redirected to another conversation. A Private
request cannot send its input or reply outside the approval's recorded
destination and text. These RPCs and their contents are local to the
owning Runner. Older clients ignore the extra Bot input fields.
## Background Bot tasks

A Bot runs a task in its own Thread. The Bot's normal conversation keeps its
existing Thread and native CLI session. The task has an independent `taskId`,
execution `threadId` and, when it belongs to delegated work, an
`originRequestId`. Its stable reservation precedes creation of its Thread.
The owning Runner creates the Task using the original conversation's Bot
identity, login, model, permission ceiling and approved scope. An agent
choosing a task folder uses the existing Thread approval path.

Owner-only `bots.tasks.start` takes the originating `threadId`, `title`,
`brief`, an optional `folder` and an `operationId`. Repeating the operation
after a restart keeps the execution Thread. A different brief under that
operation is refused. The Runner accepts four active tasks in the workspace
and two per Bot. A task cannot start another background task.

`bots.tasks.list` returns pages for a Bot, including completed tasks.
`bots.tasks.read` takes a `taskId` and resolves it to the saved Thread.
`bots.tasks.send` gives an active task a new instruction. Task questions and
approvals still belong to its execution Thread. `bots.tasks.cancel` takes
`expectedRevision`, stops the task's queue, CLI and outstanding work, and
reports whether the stop was saved. These operations never stop the source
conversation. `bots.tasks.retry` creates a separate execution attempt and
retains its link to the earlier task.

The Mac opens the conversation Task panel through `bots.profilePanel.open`
with `conversationTasks: {botId, conversationId, threadId}` or
`conversationTasks: {groupId}`. The local owner lease scopes the list and
actions to the exact Bot conversation or the Group's current members. The
panel groups active and completed tasks, shows which Group member owns each
task, and can open its reader or stop it from the list. A row may include
`origin: 'bot-handoff'` to label work begun within a delegated request. A saved
stop returns the updated row so older pages show its new status. A task
ID is checked again before reading its execution history, adding an instruction
or stopping it. The reader shows the brief, conversation messages and tool
names, and uses the saved result if execution history is unavailable. The panel
can answer once when the existing approval can show every deciding detail in
its card. Other approval types still open in the execution Thread.

A local Task Thread summary can include `botTaskActive`. The value comes
from the saved Task state and remains true while it waits for child work,
even after its current turn ends. The field carries only the activity bit,
under the execution Thread’s existing visibility rules. Older Runners omit
it and clients can fall back to the native Thread’s running state.

The terminal record preserves a reference to the full answer and any reply
still due to the original conversation in one write. An unavailable
transcript leaves a preview. The Runner keeps completed history, checks the
native queue, approvals, job state, handover and child requests on recovery,
and marks interrupted tasks when nothing still owns them.

## Teams and Chiefs

The owner can add a team, change its membership and give a member a Chief
role. `bots.teams.list` and `bots.teams.get` expose the saved roster and
chronological changes. `bots.teams.create`, `bots.teams.update`,
`bots.teams.setChief` and `bots.teams.setGrants` use the same Runner and
workspace as the Bot profiles. Writes against an existing team take
`expectedRevision`. A team may start with no Chief. Enabling the role takes
a first Chief, and an active team must keep at least one. Replacing a Chief
changes the roster in one write and removes the previous Chief's grants.
Setting `primary: true` on an existing Chief without a replacement moves that
Chief to the first position and preserves the enabled state and saved grants.
A Private Bot cannot become a Chief or receive team management grants.

A local owner desktop can open `bots.profilePanel.open` with
`chiefGrants: { teamId, chiefId }`. Its fragment lease is scoped to that
workspace, team and Chief. The page reads its snapshot on `/api/chief-grants`
and sends only the grant and the revision it read. The Runner uses the
existing Team grant setter. Closing the panel or disconnecting revokes the
lease. Both reads and saves require the local origin and the lease.

Management grants are per Chief and per operation. `createBot` allows
specific owner-saved templates with a model, login, folder and permission
ceiling, up to an owner-set total. `updateOtherBot` allows named profile
fields on specific Bots. In addition to `name`, `role` and `instructions`,
an owner can grant `model`, `effort`, `workFolder`, `color` and `avatar`.
The Bot keeps its configured login and provider when changing model, and the
Runner validates the model and effort against that login. A null effort uses
the model's default. A folder change asks the owner to confirm the resolved
folder for this Bot, even if the general tool was allowed. A null folder
clears the override. These settings apply to new conversations. Avatar
edits select a character or reset it. The owner can upload photos in Settings.
An extended grant requires Bot data format 17. A workspace bundle carrying
one of these grants declares bundle format 9.
`stopOtherBot` names the Bots it may stop. Group
grants are saved independently for creation and updates. An empty grant
set gives the Chief no management authority.

In a direct Bot conversation on a named team, `list_bots` returns that
team's ID, title and revision, its active non-Private Bots, and its visible
Groups. A Chief sees the team's Groups. Other members see Groups they belong
to. Groups with an archived, Private or departed member are excluded.
Optional `bot` and `group` selectors take an exact name or ID. Listing a Bot
includes only its visible Groups. Listing a Group includes only its members.
When both selectors are supplied, the Bot must belong to the Group.
The result carries IDs and revisions for follow-up tools, plus each Bot's
role and whether it is working in a visible conversation. This lookup uses
the existing tool approval rules and does not grant management access.

An owner can allow a Chief to edit specific Groups through
`updateGroup.groupIds`. In a direct Chief conversation, `update_group`
takes a Group ID, the current team and Group revisions, and the settings
to change. It can set the title, shared notice, reply mode, complete member
list, admin (or null), and work folder (or null to use each member's folder).
Only active non-Private Bots from that team can be members. The tool uses
normal approval. A change that assigns working folders or affects a Group
with broader permissions also asks the owner to confirm that exact change.
The Runner rechecks the grant and settings before saving through the same
service the desktop uses. The tool cannot change the Group's permission
ceiling or automatic memory settings.

After saving Group settings, the Runner sends `bots.groups.updated`
with empty params to local owner desktop connections. The app reloads
the Group list using the current connection.

The same target grant lets a Chief request `post_to_group` and
`delete_group` for an active Group on its team. Both require the current
team and Group revisions and the owner's approval of the specific action.
`post_to_group` shows the complete message before approval, keeps the
Chief's ID and name on the saved post, and uses the Group's usual mention
and reply rules. It excludes the posting Chief from the opening call.
`delete_group` archives an idle Group and keeps its history. It refuses
a Group with work in progress. After approval the Runner checks the grant
and current Group again. The local owner desktop refreshes on either save.

For an allowed Group, `group_todo` lists, adds, checks, removes or clears
completed items from the shared checklist. Changes require the owner to
approve the action. The checklist holds up to 100 items of up to 200
characters each. It uses ordinary Group history records and never runs
work or modifies a delegation. The current list is returned as `todos`
by `bots.groups.read`.

In a regular Chief conversation started by the local owner, an approved
`create_bot` call with an `operationId` saves a creation receipt for that
exact request. New Codex sessions advertise the same Chief creation calls.
The Codex adapter binds the arguments to its own active turn after the
normal tool permission check. Resumed tools may still call the original form. An approved
`create_group` calls out the exact member IDs and includes the Chief. The
owner's grant can include named templates from `createBot` through
`sameRequestTemplateIds`. A Bot from one of those templates is eligible only
if its saved creation belongs to the same Chief request. Existing explicitly
granted member IDs keep their meaning. The Runner checks each call and only
publishes a `bot.creation.result` after the matching save.
The owner Runner can recover a missing result from the saved receipt and its
original input. It finishes recovering results before freezing the workspace
for a move. Format 13 protects the receipts and the new grant. Workspace
bundles containing either require bundle format 5.

`bots.settings.permissionCeiling` takes a Bot ID, expected revision and the
highest native permission mode it can use. A narrower limit stops an active
CLI with broader permissions and applies to queued input and future
conversations. A higher limit takes effect when the owner changes the Thread setting. Failed updates keep
the last saved limit and restore the affected Thread settings when safe.

## Groups and rounds

A Group belongs to one Bot team. Its saved roster includes an optional admin, mode,
permission ceiling and configuration revision. A Bot has its own Thread
in each Group. Creating the Group starts no model. A Group message is
recorded with its resolved member IDs before the first model call.

Creating a Group requires an admin. An owner using a desktop that sends
`optionalAdmin: true` may clear it by sending `changes.adminId: null`
in `bots.groups.update`. Removing the current admin from the roster
also clears the role unless the owner names a replacement. While there is
no admin, ordinary posts call active members in roster order. Explicit
mentions keep their usual behavior. The saved reply preference applies
again when the owner selects an admin.

`bots.groups.list` reports `canClearAdmin` for clients that request
`optionalAdmin`. Group records without an admin are returned only to
clients that request it. Saving such a Group requires Bot data format 16.
A workspace bundle containing such a Group declares bundle format 8.

The owner can use Group settings to save shared instructions (`notice`)
and select an existing working folder (`workFolder`). These are optional
settings on `bots.groups.create` and `bots.groups.update`. An empty notice
clears the instructions. A null folder resets the Group to the members’
usual working folders. The Runner checks folders using its Bot folder rules.
The shared instructions and selected folder apply to the next Group call.

A round owns its queued calls, replies and summaries. Explicit mentions
can start in parallel. The everyone mode preserves the ordered calls.
A member cannot speak twice at once in one Group. Posts received while a
round is active are kept in order for the next round.

The Group book records a durable sequence and event identity. A result
points to the Thread and event that hold the complete reply. On a
restart the Runner checks admitted inputs and terminal events before
scheduling new work. The owner can stop a Group, which freezes the
active round before cancelling any of its calls.


Group replies and background task replies keep their producing Thread event
reference. `bots.groups.result` opens its retained text and returns
`{text, whole}`. The owner's `bots.groups.find {groupId, query, before?}`
searches the saved Group history and the full replies those events reference.
It returns up to twenty matching `events`, newest first, with `hasMore`.
Use the last match's sequence as `before` to continue to older results.
Preview and reply references keep the same shape as `bots.groups.read`.
An owner can review a reply as a Group note.
`bots.groups.memory.approve {groupId, seq, operationId, text}` applies the
approved text through the memory journal with the source event and a retry
receipt. With automatic memory off, posting and replying do not add notes.

The owner can opt a Group into automatic memory with `autoMemory: true` in
Group settings. A missing or false value leaves automatic memory off. After
a completed Group round, automatic review uses the Group keeper’s supported
model and writes accepted changes to that Group’s own notes.

Group creation and posting use caller-provided operation IDs to recover the
same receipt when a connection drops.

A member can use `call_group_members` within its own current native Group
call, including additional batches when the work calls for more members.
The group, member, parent call and permissions are resolved from that Thread.
Each batch has its own operation receipt. When a batch takes over a waiting
member of an earlier batch from the same caller, completed results from an
emptied batch follow that work. When several batches are ready before the
caller's summary starts, it receives their results together. The Group
book tracks the result references, and the summary reads the full replies
from their original Thread events.
The same live Group call can use `say` with a short text update.
It appears in the Group history as a `say` event attributed to that member
and leaves the call running. A background Task started in a Group is linked to that call,
retains its own Thread and approvals, and records its result in the Group.

### Scheduled Bot work

A schedule can target an existing Bot conversation, a new conversation of
a specific Bot on each fire, or a Group. Its target is saved in the existing
schedule record. The owning Runner resolves the same target at fire time.
It keeps the Schedule's run ID as the conversation reservation or Group
post receipt. This lets a Runner retry without generating another input or
a second conversation for the same fire.

The Mac opens the scheduled tasks panel through `bots.profilePanel.open`
with `conversationSchedules: {kind: 'conversation', botId, conversationId, threadId}` or
`conversationSchedules: {kind: 'group', groupId}`. A local owner lease ties the panel to
that exact conversation. The Runner checks the target again for each action
and limits the list and changes to schedules owned by that target. The
panel can create, edit, pause, resume, delete and run those schedules. The
existing native controls remain available with older Runners.

The Bots workspace opens `conversationSchedules: {kind: 'workspace'}` when the Runner
advertises `workspaceSchedulesPanel`. Its owner lease lists only this Runner's Bot schedules.
Each action rechecks ownership and creation uses a current Bot or Group destination.
With `workspaceScheduleEditPanel`, an optional `editSchedule: {scheduleId, botId,
conversationId, threadId}` opens the ordinary edit form. The Runner verifies the exact
conversation and saved target before opening the form. Opening it does not change the schedule.

The panel advertises `supportsIntervals` when it can save [elapsed Bot schedules](projects.md#schedules).

A scheduled delivery uses the lower of the recorded permission ceiling
and the current Bot or Group limit. A schedule still points to the same
conversation if the user opens another one. When the configured Bot or
Group is archived, the schedule cannot create or start work. Pause and
delete withdraw pending inputs. A turn that has already started can be
stopped separately in its Thread or Group.

### Connected devices

A capable backend can mirror the owning Runner's public Bot profiles, approved
Bot and Group notes, Group history previews, and the status of requests and
background tasks. The owning Runner removes Private Bot records before sending
the view. It withdraws the earlier public profile before making a Bot private
on a backend that can mirror Bot workspaces. A backend that cannot confirm
that capability does not receive a successful Private conversion.

An edit names its workspace, owner epoch, Bot ID, base revision and operation
ID. The backend queues it through the ordinary command lifecycle. Only the
owning primary Runner can apply it. The profile and its acceptance receipt
are saved together. A retry with the same operation ID can read that receipt.
A conflict returns the saved profile and the submitted draft. A paired
device receives the same five profile fields from a snapshot, a save receipt,
or a conflict: ID, name, role, instructions and revision. Local settings
such as model bindings and work folders stay on the owning Runner. Editing in a
connected browser or app keeps the draft until the owner settles it.

Fork capability `bot.workspaceProjection` and Bot storage format 8 add device editing. A Bot Thread
row sent to that backend carries `botLink` with its existing Bot,
conversation, and optional task and Group IDs. Older backends receive
the usual Thread row. Private Bot threads and their links stay local.

`phone:botWorkspaceAvailable` is the authenticated read-only availability
read for this projection. A normal `false` means no visible workspace, but
still proves that the endpoint exists. Phone and paired Web clients may use
only that normal Boolean answer as positive evidence when they must identify
a numeric-only fork backend; authentication, network or malformed-answer
failures prove nothing. They must not probe with dummy workspace IDs or infer
support from errors.

A runner instead uses the authenticated read-only `botWorkspaceMoves:pending`
query. That query needs only the live runner process, not a workspace or dummy
ID, and even a normal `null` proves that the endpoint exists. The proof is
only about deployment identity: it does not create or widen workspace
authority. Missing functions, authentication failures, network failures,
timeouts and malformed answers prove nothing, and neither client nor runner
treats the numeric scalar alone as fork evidence.

With fork capability `bot.conversationLinks`, `phone:botConversations` lists a public Bot's conversations as ordinary Threads and paired clients can [view Bot and Group schedules](projects.md#schedules).
Fork capability `bot.webConversationStart` adds [starting a Bot conversation from Web](keys.md#bot-conversations-on-paired-web).

The same device command queue accepts a note change at its memory
revision, a Group message under a stable operation ID, and a stop at
the Task revision. The owning Runner checks that the target still
belongs to the visible workspace before doing the work. Completion and
conflict are sent in the command's result. A kept Group turn can call
members through the new primary after a restart. The primary checks
the saved turn and Group call before accepting the operation. It
records the batch on the primary immediately and starts the queued
Group work when the handover clears. While a draining Runner still has a recipient conversation, its saved
completion can settle the request on the primary. Only a Thread kept by
a connected handover peer is eligible. The primary reads complete
journal lines without editing that Thread, and the existing result ID
keeps delivery repeatable across a duplicate notice or later adoption.
If the source is also still on the old Runner, delivery waits for its
handover.

`bot_remember` saves a note to the calling Bot's own memory, or to the
current Group's memory during a Group turn. An explicit `scope` uses
the authenticated Bot and its current write access. The first Chief of
an enabled Team or the admin of the current Group can save to the same
Team. A Team save normally goes to a shared topic. With `always: true`
it goes to the Team memory every conversation reads. The optional
`topic` files a note under a named Index entry. The optional `replace`
names a saved note by ID or unique text and keeps its ID and placement.
Correcting a resident Team note also requires `always: true`.
The Runner records the Bot, Thread, turn and input event.
During a handover the old Runner forwards the same operation ID to the
primary, which verifies the peer's active turn and saves the change in
the scope's existing journal. It returns the stored receipt for a retry
of that operation. If it cannot reach the primary, the old Runner does
not write a copy.

`bot_recall` lists or searches the calling Bot's accessible notes, or reads
a named topic. The default order is own, current Group if any, then Team.
Explicit scope names are resolved by the Runner using the active Bot and its
current permissions. `bot_forget` removes one uniquely identified note from
the current writable scope or an explicitly authorized scope and keeps the
removed entry in the change history. Permanent erasure is a separate owner action.

The owner's Memory dialog can pin a note or change whether a Team note is
resident in every conversation. It lists available move destinations in the same
Team. The Runner binds the selection to the current panel and both memory
revisions, then publishes the destination before removing the source. A moved
note retains its ID and history in both scopes. Permanent erasure of that note
requires linked erasure across its scopes.

With fork capability `bot.noteErasure`, a Runner can submit a scoped note erasure to the mirror only while it owns
an unfrozen workspace. The mirror remembers the workspace ID, scope kind,
scope ID and note ID across changes of Runner and epoch. It removes that row
from its device projection and ignores the same row in later projections,
including a projection sent before the erasure. A connected device cannot
queue another edit or removal for the erased ID. An already queued edit or
removal does not reach the Runner, and a late command completion for that ID
cannot save the result or draft text. The mirror retains the scope with
new note-command receipts. As soon as it remembers the erasure, reads omit the
erased row and any draft addressed to that row. Repeating the erasure request
with the same IDs redacts retained receipts in bounded transactions. Its
`done` field confirms that the mirror checked scoped receipts and older
receipts that might contain the erased note. When scope cannot be recovered
from a retained result, the mirror keeps that result until the ordinary
command-retention sweep expires it and replies with `waitingForLegacy`.
The same request can resume checking without guessing a scope. The operation
is internal to the Runner.
Fork capability `bot.noteDraftErasure` adds confirmations for registered device draft stores.
Before writing an edit or removal draft for an existing note, a device
registers the exact workspace, scope and note under its pairing and
storage ID. The server records no draft text. After removing the locally
persisted copy, the same paired store confirms the exact erasure.
An offline, expired or revoked pairing with an outstanding copy keeps
that note pending. Confirmation of registered stores makes no claim
about drafts saved before registration was supported.
On the website, a managed draft is stored in the origin's shared storage.
The tab's session keeps its reference. Duplicating a tab cannot give it
a second stored copy of the note body. The browser saves and erases
under the same origin lock, and keeps an exact marker so a delayed save
cannot put the note body back. The phone uses its existing app storage
with an installation-specific ID. A device that cannot register a new
targeted draft keeps that change in memory.
The owning Runner records a body-free intent after the journal has validated
the requested change and before it writes. Subsequent successful sync
heartbeats resume the journal, linked review checkpoints and mirror steps
with the same identity. A failure to sanitize a linked review leaves the
intent pending, and the next pass can continue after a partial write.
Running a workspace move waits for the saved erasure intent to clear.

The local owner can start a permanent erasure with `bots.memory.erase`
when `bots.memory.erasureStatus` reports `available` for a Bot or Group
scope. Pass the returned workspace ID and epoch, exact scope and note
ID, the current memory revision, a stable operation ID and
`confirmed: true`. A changed revision or ownership invalidates the
confirmation. Retrying a submitted operation preserves the receipt.
The status includes the pending note IDs, operation IDs and progress.
The history keeps a body-free receipt and shows completion once the
local and registered copies are confirmed. Conversation transcripts,
provider histories, external backups and unregistered drafts are managed
separately.
A workspace that has erased notes must carry the authority’s current note
erasure revision in both its offer and its claim. Only the owner and that
move's intended recipient can read the paged requirements. Before accepting
the pack, each checks the matching journal receipts and absence of erased
note bodies in the relevant memory scope. Older Runners can still move
workspaces that have no permanent note erasures. A managed restore preflight
checks the workspace and owner epoch of the backup candidate, then verifies
the same current erasure records. It refuses stale or mixed copies. Checking
a frozen candidate does not change the backup or install it.

The Runner can scrub an older managed workspace archive whose saved
identity, memory layout and linked review records it recognizes. It
keeps unrelated files and replaces the archive atomically after
verification. An unresolved journal, unknown file in the target scope or
unrecognized review keeps the erasure pending.

On an owning Runner with a compatible supervisor and backend,
`bots.status` advertises `managedMemoryRestore`. The owner can list the
Runner’s staged backup IDs and saved times with `bots.memory.backups`.
`bots.memory.createBackup` takes a Bot or Group `scope`, its
`expectedRevision`, and an `operationId`. It saves the scope's current
notes to the Runner's `bot-backups` folder and returns the updated backup
list. It copies neither note history nor conversation content. The same
operation ID can recover the saved result after a lost reply. The backup
is refused if the scope, its revision or the owning Runner changes while
the current erasure records are checked.
`bots.memory.backupNotes` takes `backupId` and `scope` and returns the
verified `checksum`, the live scope `revision`, and `notes` containing
only the ID and text of each restorable note in that scope. Listing the
archive does not write a note. The owner then explicitly selects a note.

The owner can recover a specific note with `bots.memory.recoverFromBackup`.
It takes `backupId`, `checksum`, `scope`, `entryId`, `expectedRevision`
and `operationId`. It reads only the chosen pre-staged local pack at
`bot-backups/<backupId>.pack`. The Runner verifies its checksum, owner
epoch and current erasures before applying a change. It uses the current
scope’s existing journal to append the selected note, with its original
ID and metadata, only if both its topic and the scope remain valid.
It refuses a changed live revision or an existing or erased note, and
rechecks the current secret policy. The backup, other notes and the
Runner’s other records stay intact. A successful or interrupted write
can be retried with the same operation ID.
A paired device can query `phone:botNoteErasures` with at most 32 exact
workspace, scope and note IDs from its own drafts. The booleans in the
reply follow the input order. Neither the old Runner nor whether the
scope currently appears in the mirror affects the lookup. An absent note
or an unsupported backend gives the device no reason to discard a draft.

### Workers on another Runner

A workspace owner can give a regular public Bot conversation a worker
on another connected Runner. `bots.workers.start` takes its Thread ID,
the other Runner's ID, the prompt, and a stable operation ID. The owner
seals the approved Bot context to that Runner's key. The backend queues
only its workspace and request IDs through the usual command queue.
The worker then claims the bounded grant and runs one native Thread
under its permission ceiling. Private Bots stay on their owning Runner.

The worker keeps the answer in its own Thread events.
`bots.workers.result` takes the originating Thread ID and request ID
and returns the worker Thread and the saved result sequence once ready.
`bots.workers.history` takes the originating Thread ID and returns up to
20 recent requests with their Runner, state and saved result reference.
Both reads use the request's original conversation. The current workspace
owner can read those requests after a workspace transfer.
A transport retry uses the original request. Only the workspace owner
has access to the grant's result. A worker's grant does not give it
permission to update the owner's Bot settings or workspace.

### Workspace moves

While a workspace is preparing, frozen or being received, the Runner
holds linked conversation queues. It refuses new messages, settings
changes and deletion of those conversations, including after a restart.
If the owner cancels before an offer, the existing queues can resume.
Once the ownership claim succeeds, the source can no longer change
those conversations.

When `bots.status` reports `workspaceMoves`, the owner can start a move
with `bots.workspace.move`. It takes a destination Runner ID, a stable
move ID and an explicit Project choice. `bots.workspace.movePreview`
lists the source Project IDs, including scopes with saved notes, and the
available destination Runners. With a `runnerId` it also lists active
Projects on that Runner. The destination checks the selected IDs again
before claiming.
Use `projects: "detach"` to detach every Project or
`projects: {assign: {sourceId: targetId}}` to name each destination
by ID. An assignment to the same ID keeps that scope. An assignment to
null leaves that Project behind. Titles do not select destinations.
Detaching leaves Project memberships and Project-scoped notes on the
source. Bot, Team and Group notes travel with the workspace.
`bots.workspace.moveStatus` returns the local transfer state.
`bots.workspace.cancelMove` takes that same move ID. A frozen source
reopens only with a cancellation from the authority. A target places
the validated Threads before claiming and opens them after the claim.
Bot reservations already in the backend move in the same claim as the
workspace and its Threads. They retain their IDs, timing, run history
and permission ceilings. A reservation with an unsettled run prevents
the move. A reservation cannot start or be edited during the claim.
The authority also remembers a cancellation issued before the offer
arrives. A late copy of the cancelled offer cannot freeze the workspace.

For a claimed move the authority keeps the source Runner, workspace, move
ID and retiring epoch. These records survive later moves and contain no
note text. Staged and cancelled moves do not add a retired source. The
most recent claim from an older backend is recorded before starting a
new move. Claims already replaced by the older backend are outside this
record; absence of earlier sources is not proof that old copies are gone.

With fork capability `bot.retiredNoteErasure`, a signed-in retiring Runner reads pending erasures for
its own workspace, move ID and retiring epoch. The list contains scoped
note IDs and their revisions. The Runner acknowledges each exact erasure
after it applies it locally and the sealed transport parts are gone.
An unresolved copy of one note does not block another. The current owner
waits for each retiring generation's acknowledgment of the selected note.
A missing ownership generation also keeps the erasure pending.

The backend drops the sealed transport parts in bounded batches after a
claim or cancellation. An active offer keeps its parts for restart and
retry. A new offer cannot reuse the ID of a recorded completed move.

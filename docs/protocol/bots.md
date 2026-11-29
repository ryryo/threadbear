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

On a Runner with the Bot experiment available, the local owner can call
`bots.list`, `bots.get`, `bots.create`, `bots.update` and `bots.archive`.
`bots.get` returns the Bot and its conversation links. Settings edits and archive
require the revision the editor began with. An archived Bot's settings and
history stay readable. `bots.conversations.create` takes `botId` and
`operationId` and returns the persisted conversation link and its `thread`
summary. A local `ThreadSummary` may carry `botLink` so the conversation header
can open the Bot page.

The local owner can call `bots.conversations.navigate` with `botId` to open
the remembered regular conversation, or the only open regular conversation
when no remembered one is available. If there is no unambiguous target the
reply has `selectionRequired: true` and the saved links remain available
through `bots.get`. An explicit choice supplies `target` with both
`conversationId` and `threadId`. The Runner verifies that those IDs still describe the same saved
Bot conversation on this Runner. Moved, uncommitted, copied, Group and Task
Threads cannot stand in for it. A successful reply carries the selected link
and the Thread summary and remembers that choice independently of the Bot's
profile revision. This call never creates a Thread or sends a message.
`bots.status` advertises this entry point as `conversationNavigation`.
An owner client that sees `conversationNavigationConfirmation: true` may
resolve and confirm the navigation with `bots.conversations.open`. With
`intent: {kind: "resolve"}`, the same selection rules apply without writing
the remembered choice. A selected target includes a `navigationStamp` for
its exact Bot, conversation and Thread on the current owner incarnation.
`selectionRequired` has no stamp. Once the current native view accepts that
exact local row, it can send the same `target` with
`intent: {kind: "confirm", stamp}`. The Runner rechecks ownership and the
exact link, then saves the choice and consumes its navigation generation.
An implicit choice must still be the current eligible default at confirmation.
It cannot become an explicit historical open if the Thread is archived while
the client is waiting.
Any successful open, including a legacy call or a repeat choice of the
same conversation, invalidates earlier stamps for that Bot. A declined,
replaced or closed view drops its pending resolution before confirmation.
An owner conflict requires a fresh choice. A transport failure during
confirmation leaves the outcome unknown and the client does not resend
automatically. The stamp stays with the native owner client. The separate
request name makes both phases fail without saving if a Runner reconnects
to a version that only supports one-step navigation.
The regular Bot conversation's summary can also include `botForegroundPrompt`
(`approval` or `question`) while a foreground card needs an answer. The field
contains no card contents and is absent from Group and Task conversation summaries.

`bots.memory.read`,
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
card counts the entries that the selected Bot's dialog can show, including
expired notes. **Manage** opens the original
memory summary and composer in the same view. The Runner uses the Bot's saved
login and model through the existing review queue. It reads only that Bot's
own memory and its team, and only its own memory for a Private Bot. It checks
ownership, the selected Bot and memory revisions again before delivering a
reply or applying an update. The local request ID deduplicates retries for the
open view. Neither the generated summary nor the answer is saved to disk.
**All entries** and **Change history** can read the selected Bot's entries
and scoped history through the same lease. Each entry carries its scope and
current revision. Pin, ordinary removal and history restore require that
revision and an operation ID. The route resolves scopes from the lease,
excluding other Bots' memory, and returns display text rather than raw journal
lines. Permanent deletion still uses the separately confirmed native operation.
When `bots.status` advertises `groupMemoryPanel`, the local owner desktop can
open `bots.profilePanel.open { groupId }` for the selected, active Group. This
memory-only lease allows the same scoped operations against that Group alone.
It cannot use Bot profile, creation, or photo APIs. The Group's current admin,
or its first remaining eligible member, handles model questions. Group entries
and history remain available without a keeper. Closing it inside the panel
revokes the lease and sends `bots.profilePanel.memory { id, groupId }` back to
the opening desktop so it can return to that same Group.

The local owner desktop can open the separate Group settings view with
`bots.profilePanel.open { groupSettings: { groupId } }` when `bots.status`
advertises `groupSettingsPanel`. Its loopback lease
is bound to the opening connection, the selected Group, and the workspace
ownership generation. It is revoked when replaced, closed or disconnected.
Returning to the Group list from its settings closes the old native view
and revokes its lease before opening another Group's editor.
The browser can read the selected settings, count and manage that Group's
memory, and submit a one-field change with `expectedRevision` and
`operationId`. The Runner checks the lease and current ownership at the
write. The same operation replays its saved receipt; a conflicting revision
returns the current settings. The lease cannot select another Group or use
Bot profile, creation, photo or arbitrary RPC routes.
The saved notice is included in the selected Group's next member input.
Changing it does not rewrite an already admitted input or any saved post.
The owning local desktop can restore a Group from a name search with
`bots.groups.reveal { groupId, expectedRevision, operationId }`. This
clears only the saved hidden flag using the same revision and receipt
contract as settings. The Group opens only after the change is confirmed.
Archived Groups can still be read without changing their archive state.

The local owner desktop may request `activity: true` with
`bots.groups.list` to receive each Group's optional `activityAtMs`.
This is the latest saved user post in ledger order, or the recorded creation
time for a new Group with no user posts. A legacy Group may have neither.
Scheduled posts and Bot results do not affect the value. The primary
notifies the local owner desktop of a saved creation or user post with
`bots.groups.activity { groupId }`.

Format 23 protects a local Group folder binding in the Group book. The
binding records the canonical directory, its filesystem identity, and the
owning Runner generation. The store checks the current native selection and
ownership before persisting the binding and settings receipt together. The
binding is private to the owning Runner and is absent from the Group
projection. A persistent marker also protects later writes to the Group
book and blocks workspace transfers after the binding has been cleared.
Creating a Private Bot folder also checks saved Group folders, including
Groups that have not yet run a member Thread.
The existing browser settings and generic Group update accept no folder input.

For Groups with a folder binding or a recorded clear, the Runner resolves the
working directory before preparing a queued member input. It checks the
current Group call and the folder identity again before opening a CLI or
handing over the input. A queued input stays queued when the directory cannot
be verified. Editing a folder never changes the directory of an already
running reply. Clearing a folder takes the member's current Bot folder or
the Runner default on the next input in that Group.
For a managed Group member input, the saved queue entry proves it has not
crossed the adapter's send boundary. The Runner retains it through CLI
startup and removes it durably just before the adapter sends. A restart
reuses the same input ID and transcript row when the queue entry survives.
Once the entry is removed, an interrupted or ambiguous send is reported as
unknown and the input is never automatically replayed.

The local owning desktop can read the selected Group's folder using
`bots.groups.workFolder { action: "read", groupId, editor }`. The editor must
be the active Group settings lease for the same desktop connection and
workspace owner. That connection can submit
`{ action: "set", groupId, editor, expectedRevision, operationId, folder }` from
the native directory picker. `null` clears the binding. The result contains
the authoritative revision and folder, plus the saved or conflict status.
The host exposes this control through the `groupFolderNative` capability.
A member or Task that has used this local binding keeps its existing Bot
link in the synchronized thread projection. The native directory is omitted.
Group and Task results continue through their existing routes.
When a Group has never set a work folder, an explicit Task directory still
uses the locally approved filesystem identity. The Runner preserves the path
through symbolic links and trailing spaces and protects its local receipt with
format 23 before starting the Task. A workspace carrying that receipt cannot
move to another Runner.

For a `group_task_work_folder` approval, the ordinary saved card has a
fixed explanation and no task arguments. Its parent Thread is the Thread
that requested the Task. A GPUI client advertises `groupTaskFolderApproval:
true` on `hello`. The subscribed, owning local GPUI connection asks
`bots.groups.taskFolderApproval { action: "read", threadId, approvalId }`
for `{ receipt, input }`. It shows all of `input` before responding with
`{ action: "respond", threadId, approvalId, receipt, decision }`, where
`decision` is `"allow"` or `"deny"`. The receipt is limited to this
connection, subscription, live parent turn and card. The desktop reads
automatically when an eligible card is visible. Unsubscribing,
disconnecting, expiration or reading the same card again invalidates
its previous receipt. Other pending cards have their own receipts.
If the card leaves the visible pane while a subscription is cached, the
desktop sends `{ action: "close", threadId, approvalId, receipt }` for its
own receipt. This also drops a receipt for a late read of a closed card.
No ordinary approval response can grant this request.
Outside the owning local desktop, the Thread list and updates show a generic
title for a locally approved Group Task and omit its working directory and
metadata derived from the title or brief. Replay and live events omit the
brief of the exact initial Task input. Later user messages and Task results
remain available through the ordinary Thread access checks.
A Task approved on the desktop can use the Group's existing working
directory without a saved Group folder. The actual one-use approval is
kept with the Task and its execution Thread in Bot data format 26 so that
the same projection rules apply after a restart. The original contents
remain on the owning desktop. Task lists, result reads and the paired device
workspace apply the same projection to the Task title, including a Task
listed in the Group. Task reads also project the request preview. Workspace
transfer refuses an owning-desktop-only Task or a
local Group Task folder before freezing the source or staging the target.

The panel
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

### Creation with an initial conversation

The local owner desktop can request a creation view with
`bots.profilePanel.open { create: true }`. This is a different lease from a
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
The current owning Runner checks the committed creation receipt, the
experiment and its supervisor again before releasing a pending greeting.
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
These unreceipted edits, including an initial picker change, refuse while a
linked conversation has a protected message waiting to be sent. Finish or
cancel that message before retrying. The initial picker invalidates the
previous execution-settings selection, not its historical save receipt.

The original execution settings panel uses the local owner lease for the
selected Bot. `GET /api/execution-settings` returns the Bot's current safe
view and the lease's model catalog. `PATCH` requires a same-origin
request, a catalog generation, the Bot revision and an operation UUID.
It accepts a model choice on the same login and execution route, or an
effort change with the expected model. With no saved choice, establish the
route in the first conversation or use a conversation's settings as defaults.
The catalog's default login is not proof of a Bot's route: the workspace
or folder may choose a pool instead. The profile does not switch a Bot to
another CLI, execution mode or login; `changeEngine` cannot authorize a
new save on another route. The response returns the operation
UUID and the current view, even when the accepted operation is older
than that view. A conflict never saves the submitted draft. The server
resolves an opaque model choice against that
lease's current catalog and captures the Bot revision and operation UUID.
A later retry with the original operation, generation and valid lease
can acknowledge the finalized choice even if the model has since left
the catalog. The reply distinguishes the saved model and effort from
the selection observed in an actual conversation run. An
explicit model default clears an earlier effort override. The chosen
login, executable, local folder and owner credential are not sent to the
panel or connected devices. For a used, direct Claude conversation with
the same login and a known inherited selection, the owner Runner prepares
the next unsent inputs at dispatch. A new bot setting does not start a
turn. The unchanged Thread and native session keep their earlier turns.
New conversations use the saved settings when they are created. Older
conversations without inheritance evidence, attached Threads and direct
conversation settings keep their own settings. The used-conversation
route does not yet cover Group, Task, phone or changes to an executable
or login. A mismatched login leaves the managed input queued.
Only an input still known to be unsent can resume from its saved slot.
The owning Runner holds workspace transfer while one of these inputs is
queued or underway.
For that direct owner path, `threads.send` accepts an optional version-4
`submissionId`. Reusing it with the same input returns the same accepted
turn. It cannot be used with a Thread key, a forwarded client, an
explicit origin or an authority ceiling. A managed `turn.completed`
event can report `botInputDelivery` as `notDispatched`, `acknowledged`
or `unknown`. An unknown delivery remains visible and is never
automatically replayed.
Storage format 20 protects the saved settings receipts and the
corresponding workspace bundle uses format 11. The receiving supervisor
must support that storage format before staging the bundle.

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
The model is asked for up to eight changes. If it returns more, the Runner
checks the whole bounded response and saves valid proposals in cards of up
to eight. All cards for that response and the cursor are saved together.
The automatic review can read again from the same starting point once every
proposal in that response has been decided, at least eight were kept, and
at least one changed the notes. A verified existing note counts as kept for
a matching add, without modifying the note. The next read can also include
still-unassigned later events. The Runner saves the new cursor and the next
set of proposals together and checks the original input before reading again.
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
`bots.reviews.updated {botId, threadId}` is sent to authenticated local
owner connections after saving a new report. It carries no proposals or
account data. A matching open review view can reload `bots.reviews.list`.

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
The Bot's recall tool reads its own memory, the Group it is currently
speaking in, then its Team. An explicit scope selects only one memory.
Names resolve against active, visible peers in that Team. A Private
peer, a different Team or Group, or a Project with no current grant
cannot be searched or suggested. A rejected request cannot recover
another scope's pending journal. Project membership alone does not
grant access to the separate Project memory journal.

`bots.memory.scope.tidy` uses a Bot's selected login and model for a changed
scope. It takes the scope write fields and `botId`. It reports merged, moved
and retired counts. It numbers all eligible unpinned notes, including topic
notes in the scope. An unusable nonempty reply leaves out model changes but
still retires eligible expired notes. A failed or blank model call leaves the
notes as they were. The model ledger records each call without its text. The
journal can undo the latest batch if none of its affected files has changed.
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
mirror rows and their sidebar entries have been withdrawn. The same operation
can resume a pending conversion after an interruption or a failed withdrawal.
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
The Runner rechecks the request ledger immediately before it hands a
preparing input to the CLI. If the request can no longer be delivered,
its saved input is withheld from recovery and never becomes a receipt.
The same check runs when a missing CLI session would replay an input.
A desktop whose cancellation reply fails reads the same request from its
original, still-selected conversation on the same connection. It uses the
saved state to update the card without sending another cancellation.
A cancelled request can keep an already recorded reply. It may also keep
its first successful late answer, but only when the recipient's saved history
proves which input and any child or Task continuation the answers belong to.
A queued input, a shared or steered turn without per-input evidence, a cut-out
event, or an interim answer while a child has no delivered result is not
proof. Completion and recovery never send a reply or restart the request.

The owner can read a retained reply through `bots.requests.get` from the
exact originating Thread. The Runner checks current ownership, both saved
conversation links and both Private classifications. If the link or ownership
no longer matches, or the retained result was cut out of the recipient's
history, request responses omit the reply itself, including its preview. The
saved cancellation and revision do not change. If those checks pass but the
long text cannot be verified against its saved length and hash, `get` returns
only the saved preview with `whole: false`.

Saving a cancelled request with a `reply` reference requires Bot data format
24. A supervisor that cannot protect that format still records the cancellation
without the reply and stops its queued delivery. Storage failures are not a
compatibility fallback. A workspace with a retained reference uses envelope
version 14; the receiver checks the envelope and protects format 24 before
staging it.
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
A checkpoint with automatic review batches or input fingerprints requires
Bot data format 13. A workspace carrying those checkpoints uses envelope
version 5. The receiving Runner validates each checkpoint against its
conversation, Bot and Thread before protecting format 13 and staging the pack.
A Group review checkpoint belongs to one Group ledger. Its reviewed ranges
and source post IDs must match that ledger. A workspace containing a Group
review checkpoint needs Bot data format 25 and envelope version 15, protected
before staging and again before accepting the transfer. Erasing a Group note
replaces the corresponding review copies in that Group's checkpoint and in
managed legacy backups with bodyless decisions. Unrelated reviews stay intact.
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
`bots.tasks.send` gives an active task a new instruction. An exact replay of
an already accepted `operationId` for that Task returns the original
`turnId`, even if the Task ended while the reply was missing. The owning
Runner still checks the execution Thread's Task and Bot identity. A new
instruction after completion, or new text under a saved operation ID, is
refused. Task questions and approvals still belong to its execution Thread.
`bots.tasks.cancel` takes
`expectedRevision`, stops the task's queue, CLI and outstanding work, and
reports whether the stop was saved. These operations never stop the source
conversation. `bots.tasks.retry` creates a separate execution attempt and
retains its link to the earlier task.

The terminal record preserves a reference to the full answer and any reply
still due to the original conversation in one write. An unavailable
transcript leaves a preview. On cold restart the Runner keeps Task inputs
still in the native queue when the complete log has neither a dispatch
record nor evidence that the input was in flight. Before sending, it
rechecks the Task journal and the exact work or reply Thread. A recorded
reply that was still queued can reach the original conversation after
restart. The Runner checks approvals, job state, handover and child
requests on recovery and marks interrupted tasks when nothing still owns
them.

The local desktop can open a Task view with
`bots.profilePanel.open {taskTarget}`. The target is
`{kind:"conversation",botId,conversationId,threadId}` or
`{kind:"group",groupId}`. The selection binds to its Owner connection
and the current workspace generation. The first-party page reads that
selection's Tasks and their persisted history. It never accepts an
arbitrary execution Thread ID from the page. A history cursor is bound
to the open selection, exact Task, step-display choice and log boundary.
Each page also carries an opaque visibility epoch bound to the same
selection and to withheld and rewound rows. While the Reader remains
open it refreshes the head, including after the Task has finished. An
epoch change replaces older displayed pages until they are read again.
A refresh of the head may present both its last epoch and ending log
position. When both still match, the Runner returns an unchanged reply
without serializing the already displayed transcript again.
Closing the view, changing the connection or losing ownership invalidates
it. Its follow-up uses a stable operation UUID for an exact retry. Its
stop action checks the displayed Task revision and distinguishes a
saved stop from a failed save. Both resolve the selected Task on the
Runner before acting. These local views do not add any relay or
paired-device operations.

`bots.taskApprovals` is a separate native-only RPC for the local owner
desktop. `{action:"select", target}` takes the same conversation or Group
target as the Task view and replaces the connection's earlier native
selection. The result contains a selection ID. `{action:"read",selectionId}`
reads current Task approval cards. To answer an eligible single-tool card,
send `{action:"respond",selectionId,taskId,executionThreadId,approvalId,decision}`
with `allow` or `deny`. The Runner rechecks the current source, execution
Thread and live approval and uses the existing approval response handler.
`{action:"inspect",selectionId}` returns the same direct cards and brief
navigation rows for Tasks that still need an answer in their own Thread.
Each row contains only the Task ID, name, and prompt kind. An
`{action:"open",selectionId,taskId}` request resolves the execution Thread
from that selection after checking that an outstanding prompt still needs it.
The desktop opens the existing Thread card to answer; the response carries
no approval ID, question content, or secret.
`{action:"clear",selectionId}` clears only that selection. A disconnected or
replaced selection cannot read or answer. Task Reader HTTP does not receive
approval cards, IDs or a response operation.

## Teams and Chiefs

The owner can add a team, change its membership and give a member a Chief
role. `bots.teams.list` and `bots.teams.get` expose the saved roster and
chronological changes. `bots.teams.create`, `bots.teams.update`,
`bots.teams.setChief` and `bots.teams.setGrants` use the same Runner and
workspace as the Bot profiles. Writes against an existing team take
`expectedRevision`. A team may start with no Chief. Enabling the role takes
a first Chief, and an active team must keep at least one. Replacing a Chief
changes the roster in one write and removes the previous Chief's grants.
A Private Bot cannot become a Chief or receive team management grants.

Management grants are per Chief and per operation. `createBot` allows
specific owner-saved templates with a model, login, folder and permission
ceiling, up to an owner-set total. `updateOtherBot` allows named profile
fields on specific Bots. `stopOtherBot` names the Bots it may stop. Group
grants are saved independently for creation and updates. An empty grant
set gives the Chief no management authority.

`bots.settings.permissionCeiling` takes a Bot ID, expected revision and the
highest native permission mode it can use. A narrower limit stops an active
CLI with broader permissions and applies to queued input and future
conversations. A higher limit takes effect when the owner changes the Thread setting. Failed updates keep
the last saved limit and restore the affected Thread settings when safe.

## Groups and rounds

A Group belongs to one Bot team. Its saved roster includes an admin, mode,
permission ceiling and configuration revision. Creating the Group still
requires an admin and starts no model. A capable local desktop sends
`optionalAdmin: true` on `bots.groups.list`, `bots.groups.read` and
`bots.groups.update` and `bots.groups.archive`. The list reports
`canClearAdmin` when the primary Runner and supervisor can write the new
state. The desktop can then send `changes.adminId: null` to clear the role.
The saved mode remains unchanged. An ordinary new post without mentions
then goes to the eligible members in their saved order. This does not
appoint a replacement or authorize admin-only calls. Removing the admin
without naming a successor in a capable update also clears the role.
Legacy views do not receive Group records without an admin and cannot
change a Group to that state. The Runner writes Bot format 22 before
first saving this state or an extended Group setting or settings receipt.
A transfer containing any of those records requires workspace bundle 13.
A Bot has its own Thread in each Group. A Group
message saves its resolved member IDs before the first model call.

A round owns its queued calls, replies and summaries. Explicit mentions
can start in parallel. The everyone mode preserves the ordered calls.
A member cannot speak twice at once in one Group. Posts received while a
round is active are kept in order for the next round.

The Group book records a durable sequence and event identity. A result
points to the Thread and event that hold the complete reply. On a
restart the Runner checks admitted inputs and terminal events before
scheduling new work. A summary wakes only when at least one child left
a completed result. The summary receives each finished result in Group
sequence order and marks any reply whose full text can no longer be read.
The owner can stop a Group, which freezes the active round before
cancelling any of its calls.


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
receipt. Posting and replying alone do not add notes.

The automatic Group review reads a snapshot of the owning Runner's saved Group
book after its current round and queued posts settle. Human posts supply
evidence. Scheduled posts do not. Group replies can supply context only when
their source is still visible in a matching Group Thread. The input selector
uses the effective administrator or the first eligible member in saved order.
The primary Runner queues one review after two seconds with the keeper's saved
login and model, unless the keeper has turned automatic review off. Its first
window is fixed before the model call. An explicit desktop language can be
saved with a human post as `reviewLanguage: "en" | "ja"`. It supplies a
fallback when the post does not identify the language. An older client or
the system setting leaves language inference to the review. A retry of a
saved post retains the language first accepted. Matching changes are saved directly in
that Group's memory journal. Team notes can supply context and cannot be changed
by this review. Repeated adds are kept without a duplicate. A full batch that
saved changes can read the same verified input again, within the original pass
limit. The checkpoint keeps operation progress across interruption, discards
copied proposal text when it settles, and cannot travel with a workspace while
the Group journal writes are in progress. After saving, the owning local
desktop receives `bots.groups.memoryUpdated {groupId, changed}` without note
text. A connected desktop keeps each Group's latest notice for 3.2 seconds,
including while the owner is looking at another view. The notice is visible
only in that Group and opens its existing memory view on click. Notices belong
to the current connection. After a reconnect, the saved notes remain available
in the memory view.

An interrupted first window is an unread start position. Replacements must
start reading from that same position, prove every owner post through the
replacement's end, and use only visible, fully verified replies. The original
window remains until a matching result is committed. Neither an inaccessible
reply nor a stored preview is proof of deletion. A compatible owning Runner
can replace a mismatched window after a verified local keeper change or an
explicit retry authorized by the current Group memory lease. A keeper change
can only replace the proven page. Newer posts stay unread for subsequent
pages. A missing ledger sequence prevents a replacement from skipping it.
This check never releases an existing review batch or bypasses an erasure
hold. If the write response is lost after a manual retry commits its batch,
the existing queue resumes that write with its original receipt and the
same bounded retries as an automatic review. It does not call the model again.

The Group book saves the keeper-change proof in the same write as the membership
change. The proof names the old and new keepers, Group revision and owning
workspace generation, and contains hashes only. It is checked against the
original reservation and the proposed replacement on every attempt. A later
owner cannot reuse that authority. Books with this proof require Bot data
format 27 and workspace transfer envelope 16, including when the proof is
historical.

Group creation and posting use caller-provided operation IDs to recover the
same receipt when a connection drops.

A member can use `call_group_members` within its own current native Group
call. The group, member, parent call and permissions are resolved from that
Thread. A later delegation can reuse a waiting reservation or queue a follow-up
for a member who already received their first input. Each operation keeps its
own receipt, and an existing active input is kept intact. Saving the added
delegation relationships requires Bot data format 14 and workspace envelope
version 6. A background Task started in a Group is linked to that call,
retains its own Thread and approvals, and records its result in the Group.

Intermediate member replies are projected from committed Thread events.
Their sequence references and per-call delivery state require Bot format 16
and workspace envelope version 8. The references are only accepted for
the active call of the matching Group participant and turn.

A Group member's prompt separates earlier references from current round
messages. The selected history and its upper sequence belong to the same
call as the queued input. The cursor advances only when the primary Runner
has a positive adapter receipt for that exact input and native Thread. A
queued input or an unknown response after reconnect leaves it in place.
The receipt is internal and carries no message text. A plain owner post can
join a running round. A post during finalization waits for the next round.
These receipts and cursors require Bot format 17 and workspace envelope
version 9.

Within the owner-only Bot memory panel, Team notes can switch between the
resident layer and a topic. The change names the selected file, note ID,
raw-line fingerprint, current revision, and operation ID. Recovery applies
the existing journal intent before serving the same receipt. The journal's
move row does not appear in change history or support Undo. The Runner must
protect Bot format 15 before accepting a layer change. A workspace with
these rows uses envelope version 7 and cannot be packed with an unfinished
layer change.

A move between memories uses the selected file, note fingerprint and both
memory revisions. The owner saves an intent with its workspace generation
before publishing either journal change. It confirms the destination add
receipt or the unchanged matching destination before removing the source.
The add and remove stay separate for change history. The intent holds no
note text. The Runner must protect format 18 before writing the intent.
An erasure that follows a confirmed or pending move cannot use the legacy
single-scope erasure operation. It must account for all verified linked
scopes, their managed copies, and current ownership before reporting success.
An unrelated scope with the same note ID is not linked by that ID alone.
Workspace envelope 10 carries the completed receipts and refuses to stage
while either memory still has an unfinished move.

The owner-only memory panel issues move choices for its current memory.
A choice names an allowed destination in the selected Bot or Group's
Team and binds its current revision to the panel lease. The Runner
rechecks the source, destination and permissions on submission. It
holds reads and writes on either memory while an interrupted move is
being recovered, so the temporary second copy is not presented as two
independent notes.

### Scheduled Bot work

A schedule can target an existing Bot conversation, a new conversation of
a specific Bot on each fire, or a Group. Its target is saved in the existing
schedule record. The owning Runner resolves the same target at fire time.
It keeps the Schedule's run ID as the conversation reservation or Group
post receipt. This lets a Runner retry without generating another input or
a second conversation for the same fire. Bot conversation inputs are saved
to the native queue before the Runner acknowledges delivery, including
while the conversation is busy.

A scheduled delivery uses the lower of the recorded permission ceiling
and the current Bot or Group limit. A schedule still points to the same
conversation if the user opens another one. When the configured Bot or
Group is archived, the schedule cannot create or start work. Pause and
delete withdraw pending inputs. A Group pause can retry withdrawal of a
queued member input after its Group round has stopped. It records a pause
for that input without retiring the whole schedule. Resuming can deliver a
new run with its own receipt. A turn that has already started can be stopped
separately in its Thread or Group.

Bot timing stores exactly one of the existing one-off UTC time, a legacy
cron rule, or a Bot timing rule. The new rule is an elapsed interval in
seconds, or a local clock time and IANA zone for each day or selected ISO
weekdays. The Scheduler uses the saved UTC next run as the floor. It saves
the chosen due occurrence and its next slot before delivery. A retry of
the same occurrence keeps the same run ID. Daily and weekly rules skip a
missing local time and use the earlier UTC instant for a repeated time.
Before storing an exact timing rule or its pending occurrence, the owner
Runner verifies that its supervisor can protect Bot format 19 and writes
that format requirement. An older Runner may interpret an unknown rule as
ordinary due work, so the supervisor refuses such a rollback.

On the owning local desktop, `bots.status.schedulePanel` advertises the
original Scheduled Tasks view when exact timing is supported locally. The
existing owner-only `bots.profilePanel.open` accepts `{ scheduleTarget }`
with either the selected saved conversation's `kind`, `botId`,
`conversationId` and `threadId`, or the selected Group's `kind` and `groupId`.
This route does not accept a new-conversation target. The loopback web view
gets only a short-lived lease for that exact target. It can list, create,
edit, pause, run and delete only that target's reservations; it cannot call
other Runner methods or choose a destination. Each authenticated local
desktop connection has its own selection. Closing or replacing that
view, disconnecting or losing target/workspace authority revokes its
lease independently of the other connections.
The desktop's second delete click confirms the same schedule revision
shown by the first click. If another connection changes the schedule,
the desktop asks for a fresh confirmation and the Runner rejects a
request carrying the old revision.
For Run now, the view supplies an operation UUID and the displayed
schedule revision. The target comes from the lease. An uncertain response
leaves the same UUID and revision in the open view for retry. A committed
local receipt survives Runner restart and does not spend the next
recurring slot. Local history keeps the latest receipt and up to 200
receipts within 30 days and an 80 KiB compact storage budget.
The view does not retry a mutation with different timing or fall back after
an uncertain result. Without a supported web runtime or Runner, the
existing native editor still creates ordinary schedules for that same
selection. It cannot rewrite an existing exact recurrence.

The synchronization backend advertises exact Bot schedules on the existing
runner heartbeat with `apiVersion` 113 or later and `exactBotSchedules: 1`.
The version alone is insufficient. Boxes do not receive this capability.
The Runner waits for a fresh acknowledgement before opening the exact
schedule connection. A failed or incompatible heartbeat revokes that
connection. A later acknowledgement allows a new connection and does not
make an interrupted request from the old connection current again.
Each exact request also names the registered Bot workspace, ownership
epoch and current Runner process. A backend schedule cannot fall back to
running from an old local copy.
The existing Scheduler refreshes the separate scoped rows and takes an
exact claim before dispatch. Its saved Thread or Group receipt uses the
same run ID if the claim or finish response is lost. The scoped read and
automatic delivery path does not accept an edit, removal, manual run or
workspace transfer until the corresponding backend operation is ready.

### Connected devices

A capable backend can mirror the owning Runner's public Bot profiles, approved
Bot and Group notes, Group history previews, and the status of requests and
background tasks. The owning Runner removes Private Bot records before sending
the view. It withdraws the earlier public profile before making a Bot private
on a backend that can mirror Bot workspaces.

An edit names its workspace, owner epoch, Bot ID, base revision and operation
ID. The backend queues it through the ordinary command lifecycle. Only the
owning primary Runner can apply it. The profile and its acceptance receipt
are saved together. A retry with the same operation ID can read that receipt.
A conflict returns the saved profile and the submitted draft. A paired
device receives the same five profile fields from a snapshot, a save receipt,
or a conflict: ID, name, role, instructions and revision. Local settings
such as model bindings and work folders stay on the owning Runner. Editing in a
connected browser or app keeps the draft until the owner settles it.

Backend API 108 and Bot storage format 8 add device editing. A Bot Thread
row sent to that backend carries `botLink` with its existing Bot,
conversation, and optional task and Group IDs. Older backends receive
the usual Thread row. Private Bot threads and their links stay local.

A backend that advertises `threadBotDetail: 1` in `phone:me` supports
`phone:threadBotDetail { token, threadId, requestId }`. The exact Thread,
its Bot conversation, and the current owning workspace come from the same
server read. The client supplies no Bot or workspace ID. Only an ordinary,
public Bot conversation with a unique eligible profile on the owning Runner
can be shown. A missing, withdrawn, ambiguous or moving target returns
`{ status: "unavailable", requestId }` with no title or profile. A successful
reply returns `status: "ready"`, `requestId`, `threadId`, `runnerId`, `botId`,
`conversationId`, `workspaceId`, `epoch`, `checkedAt`, `expiresAt` and the same
five public `profile` fields as other paired Bot views. Times are in Unix
milliseconds. Pending relocations may not show an old owner's profile.
An invalid or expired pairing receives the ordinary authentication error.
The typed capability is required even if the backend's API version is higher.
For reconnects and foreground return, paired clients wait for the response
to a new request ID and hide the previous detail until it has been approved.
An open detail uses the workspace established by its first accepted reply.
It can follow the same conversation to a new owner only after reauthorization.
Opening or closing the detail neither creates a conversation nor posts a
message. The original Thread ID remains the page's navigation identity.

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

#### Paired Group detail

A backend advertising `groupDetail: 1` in `phone:me` supports
`phone:groupDetail { token, runnerId, workspaceId, epoch, groupId, requestId }`.
The capability, not the API version, enables the route. A paired browser or
phone takes the exact Group locator from `phone:botWorkspaces`, using that list
for discovery only. `requestId` is a fresh version-4 UUID for the read. The
query does not accept a Thread ID, create anything, or grant access to any
other scope.

In the same read, the backend requires exactly one projection for `runnerId`
whose `ownerRunnerId`, `workspaceId` and positive integer `epoch` match the
locator, and exactly one matching current workspace owner with no staged move.
The projection must contain one valid Group with that exact ID. Missing,
withdrawn, ambiguous, malformed or moving targets return only
`{ status: "unavailable", requestId }`. No old owner's projection, other Group,
or name match substitutes for it. An invalid or expired pairing returns the
ordinary authentication error. A move requires a newly selected locator from
the current workspace list; the server does not redirect the old one.

A ready reply is `{ status: "ready", requestId, runnerId, workspaceId, epoch,
groupId, checkedAt, expiresAt, group }`. Times are Unix milliseconds, and
`expiresAt` is the pairing expiry. `group` carries only the existing `id`,
`title`, `status`, `queued` and `events`. Status is `idle`, `running`,
`finalizing`, `done` or `stopped`. The queue count is a nonnegative integer.
Events are the Runner's ordered preview rows with `id` and `text`, up to the
latest 20 text events. There is no Group root Thread ID, author metadata,
timestamp, history cursor or full reply in this projection. Never use a
participant or Task Thread as the Group view or the destination of a Group post.
If the exact Group has a unique valid memory scope in the same projection,
the ready reply also includes `memory` with that Group's existing note rows
and revision. Group note writes also require that exact scope and current
owner, with no staged move. The inventory is not a fallback for memory in
the Group view.

Keep the paired Group route separate from personal Bot or Thread navigation.
Render and enable the composer only for a valid, current `ready` reply matching
all four selected locator fields and the outstanding request ID. On selection
or pairing change, reconnect or foreground return, discard the old detail and
wait for a fresh read. Missing capability, expired pairing, refusal, malformed
or unknown replies must not reveal cached Group history or enable sending.

Send plain text through the existing `phone:actOnBotWorkspace` with the same
`runnerId`, `input.workspaceId`, `input.epoch` and `action: { kind: "group.post",
groupId, text }`. The mutation repeats the detail authority check in the
transaction that queues the command; it does not trust the earlier read. A
refused target queues nothing. The Runner still checks the target before
applying it. Keep the draft and the same `input.operationId` for an exact
retry, not for sending to a different locator. A queued command is not a saved
post: only a `done` command with `{ outcome: "saved", eventId }` confirms it.
Malformed or unknown receipts are not success, and a command receipt does not
supply a Thread or replace a fresh detail read. Ignore late replies that do not
belong to the active selection and submission. Other paired workspace actions
keep their existing contracts.

The command keeps a content-free Group-post marker after removing its input.
Both ordinary and late finish retain only a valid `{ outcome: "saved", eventId }`
for these posts. A failed Group command reports `delivery: "uncertain"` if a
Runner took it, or `delivery: "not-delivered"` if no Runner took it. An uncertain
command can have committed a post. Retry it with the same exact payload and
operation ID.

On the Web, the draft and any saved post awaiting its visible event belong
to the current pairing and exact Group locator. Unbound older drafts are
not reloaded. Open the Group at the newest message or a still-present saved
scroll anchor. Follow new messages at the bottom and let readers return
to the newest message without leaving the conversation.

The paired Group history candidate reads from the owning Runner's Group
ledger and prepares one selected Group page. The existing 20-row mirror
and paired phone contract are unchanged. The candidate is local to the
Runner. A page includes the ordered public members, nullable admin,
effective answer mode and notice. Only explicitly supported ledger rows
are included, with the saved event ID and sequence. Status rows carry no
tool text. The page includes no member Thread route, full reply or image.

A first page fixes the ledger high-water sequence. Further pages use that
watermark and an exclusive boundary identified by the previous page's
oldest visible event ID and sequence. A changed or now-private boundary
cannot resume the read. Appends past the watermark appear on a new head
request. Pages are capped at 20 visible events and 64 KiB of UTF-8 JSON
and displayed text passes through the paired-output scrubber.

The selected history wire expects an independent `groupHistory: 1` capability.
API 121 and the exact-schedule capability do not imply history support. It uses
existing Convex connections for the paired client and its owning Runner.
An in-flight read is bound to the pairing, exact Group locator, current primary
process and its active visibility generation. A move, a process replacement or
a withdrawal retires those reads before a waiting page can be collected.
No page body is stored in a generic command, returned in status, or sent to a
different owner. Clients discard replies for a closed or superseded read.
An authority update processed at or after the client's previous local
deadline cannot extend that same generation's already-closed read, even
if its expiry timer has not run. A separately approved generation starts
with a fresh page.
Paired history checks the pairing deadline at admission. At the deadline
it reports no active history authority and does not allocate a new ticket.

A request for an older page reuses the authorized prior boundary, with a fresh
request identity. The preceding page's request identity is not a public ledger
position. Within that authority a boundary can be retried after a missing
response. Each page agrees with the requested Group, has strictly ascending
event sequences and unique event IDs, and contains only visible current-member
rows or the explicitly allowed non-member forms. An older page has the same
high-water mark and every returned sequence is before its boundary. Its optional
next boundary is the earliest returned event. Missing next boundary means the
start of history. Invalid cursor, temporary failure and lost access are distinct.
A delayed result must pass the exact current authority check at collection.
The Runner seeks an older boundary in sequence order, then checks its exact
event ID and current visibility before reading the previous page.
The local page renderer uses the selected saved book directly and returns
only the detached page. A cold read still parses the full book.
The cached Group book owns the recorded events and state. A writer retaining
its editable draft or reusing its schedule input cannot change a saved page.
After a Group book write throws, the next read checks the saved book again.
This lets a retry recover a committed post without replacing it with a new
event or reading a stale history snapshot.

Within one live visibility generation, a refreshed head can append to the
loaded window when it overlaps its latest visible row. When a valid head
starts after that row and has an earlier boundary, the client keeps the
loaded window and its earlier boundary. The latest-message control requests
a fresh head on demand and replaces the window on success. The gap carries
no rows and has no unread count. This does not resume a cursor after the
visibility generation changes.

The candidate uses `pairedGroupHistory:authority/request/status/consume/cancel` for
pairings and `pairedGroupHistory:pending/take/finish/revoke` for the current
non-Box primary Runner. The authority watch contains no body, and a request
must name the generation it observed. It cannot join a newer generation
when retried. A cancelled request leaves a short body-free receipt to stop a
late retry reopening it. A ready status contains no body. Consume checks the
authority, returns the page once and removes the body in the same mutation.
Its optional continuation is an opaque reference bound to the authorized
pairing and generation. The Runner-scoped revoke retires only the exact active
workspace, epoch, process and generation. A body-free receipt makes the same
revoke safe to retry after a lost reply. The receipt does not revoke another
generation, and guessing an unrecorded grant does not count as withdrawal.
A periodic sweep also removes expired receipts. Before issuing or renewing
grants, the Publisher must reject replay of a revoked generation and bound
request freshness to this receipt window. No lease issuance or capability is
active until the local membership and visibility write paths enforce revocation
before the change.

The separate Runner-only full-reply reader requires the same Group
authority and an exact event ID and sequence. It checks that the current
member's saved call and complete turn match the Group event, including any
missing or withheld sequence, before redacting the verified body. If the
redacted result is over the response budget or the source cannot be
verified, the original preview stays available. Group Task results need
their own source proof. These local readers are not paired endpoints.

`bot_remember` saves a note to the calling Bot's own memory, or to the
current Group's memory during a Group turn. The Runner resolves the scope
from the conversation and records the Bot, Thread, turn and input event.
During a handover the old Runner forwards the same operation ID to the
primary, which verifies the peer's active turn and saves the change in
the scope's existing journal. It returns the stored receipt for a retry
of that operation. If it cannot reach the primary, the old Runner does
not write a copy.

The owner Runner's original-style memory tools use a separate handover
method, `drain.bots.writeMemory`. It accepts remember with an optional
replacement or topic, and forget with an entry selector. Both require an
operation ID. Legacy Runners handle the older add method, so an extended
request cannot be interpreted as a new note. The primary checks the
authenticated active input, current Bot and Group, and scope authority on
every attempt. Team and Project writes require explicit current grants.

The scope journal is the acceptance boundary for file mutations. The
primary binds the operation to a digest of the workspace, Thread, turn,
actor, exact authorized scope and payload, and saves the original
snapshot digest. The binding contains no note or selector text. A retry
uses the already authorized scope, returns a matching journal receipt,
or proceeds against the same snapshot only. An unchanged result keeps
its original revision. Forget journals an ordinary removal, including
last-topic cleanup, and the owner can restore it from history. Permanent
erasure remains a separate confirmed operation. The binding index
requires Bot data format 21 and workspace envelope 12.

With backend API 110, a Runner can submit a scoped note erasure to the mirror only while it owns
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
Backend API 112 adds confirmations for registered device draft stores.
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

On backend API 111, a signed-in retiring Runner reads pending erasures for
its own workspace, move ID and retiring epoch. The list contains scoped
note IDs and their revisions. The Runner acknowledges each exact erasure
after it applies it locally and the sealed transport parts are gone.
An unresolved copy of one note does not block another. The current owner
waits for each retiring generation's acknowledgment of the selected note.
A missing ownership generation also keeps the erasure pending.

The backend drops the sealed transport parts in bounded batches after a
claim or cancellation. An active offer keeps its parts for restart and
retry. A new offer cannot reuse the ID of a recorded completed move.

### Local Group metadata before paired history authorization

When a paired-history publisher has sent or is about to send a workspace
visibility grant, the Runner tracks that exact grant before sending it.
A local write which changes the Group's displayed name, ordered roster, admin,
answer mode, notice, or archive status must revoke the tracked grant before
the Group book changes. A pending revocation blocks new reads and grants.
Concurrent writes share the outstanding acknowledgement, then run their own
existing owner, settings selection, and revision checks against the re-read
book. A Team create or membership update can also change Group eligibility
without rewriting the Group book. These writes and the Owner profile, badge,
archive and privacy updates and an explicit Chief profile grant share the
same protection. A delegated edit rechecks the same active turn and grant
after the wait. Instructions and
photo-only changes do not change the public Group badge.
Unrelated Group ledger appends and settings which do not appear in the
paired history do not wait for that acknowledgement. An unknown acknowledgement
keeps the write blocked and the grant unavailable locally. Retry uses the same
grant and reads its recorded withdrawal if the first reply was lost.
The basic local guard does not infer expiry or mark an offline write safe.

Local history rendering uses one settled redaction policy for a page or
whole reply. That policy is process-local and contains no serialized values.
An in-progress or incomplete source scan, a new value, or a replacement rule
invalidates the captured policy. Directory and file I/O errors keep the policy
unavailable until a successful scan of that source. Work that finishes after
a scan deadline cannot change the recovered policy. The owning Runner must check the same
policy again before accepting or sending the prepared page. A publisher
must close the old visibility generation and confirm its withdrawal before
issuing a new one. Values and fingerprints of values are not authority.

This local Group guard does not publish a grant. Before enabling the paired
wire, apply the same ordering to paired Bot edits,
redaction changes, workspace transfer, and the verified primary lifecycle.

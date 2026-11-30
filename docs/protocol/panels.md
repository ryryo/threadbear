# Runner protocol: Highlights, panels and connectors

Part of the runner protocol. [docs/protocol.md](../protocol.md) has the rules for all of it and which file each section is in.

## Highlights

The Mac app's right-hand rail (like VS Code's secondary side bar) has a
button per panel, Patches at its foot, and Highlights at its head: what a
thread has made, shared and pinned for Mike, so it doesn't scroll away
with the transcript.

```ts
type HighlightKind = "file" | "link" | "pr" | "commit"
type Highlight = {
  id: string            // "<kind>:<path, url or sha>"
  kind: HighlightKind
  title: string         // the file's name, a link's text (else host and
                        // path), "owner/repo#12", a commit's first line
  url?: string          // link, pr
  path?: string         // file: absolute
  how: "pinned" | "written" | "opened" | "mentioned" | "created" | "committed"
  note?: string         // a pin's reason, in the agent's words
  show?: true           // no longer sent: an older runner's pin asked to be shown
  sha?: string          // commit: short sha
  branch?: string       // commit
  pushed?: true         // commit: a later git push in the thread sent its branch
  watched?: true        // pr: its auto-fix wand is on
  seq: number           // the event it was first seen in (a pin: lastSeq then)
  lastSeq: number       // the latest event that mentioned it
  at: string            // when it was first seen
}
type ThreadHighlights = {
  highlights: Highlight[] // pins first, then the rest newest first: at
                        // most 80 (pins are always kept)
  edited: string[]      // files the thread edited, absolute, newest first,
                        // at most 200
  brief?: { text: string; at: string } // the librarian's line on where
                        // the thread is up to (see Projects)
  runs?: CiRun[]        // GitHub Actions runs its pushes, dispatches or re-runs set off
}
```

The runner finds them in the thread's events, with no model, the first
time a client asks and then from where it got to:

- **Files written**: a `Write` (or Codex file change) of something Mike
  would look at rather than code: `.md`, `.html`, `.pdf`, images, video,
  `.csv`, `.txt`. Code goes in `edited`.
- **Opened**: each file or URL a command passed to `open` (`open -a App`
  skips the app). A relative path is taken from the thread's folder and
  must exist.
- **Mentioned**: links in an `assistant.text` (Markdown links and bare
  URLs) and absolute or `~/` paths of files that exist (in a link or in
  backticks). A GitHub pull request's URL is a `pr`. A URL over 2,000
  characters isn't one.
- **PRs created**: pull request URLs in the output of a command that ran
  `gh pr create`.
- **Commits**: the `[branch sha] message` line `git commit` prints. A
  later `git push` that prints `a..b branch -> branch` (or `[new branch]`)
  marks that branch's commits `pushed`.

**Pins.** An agent pins with the `pin` tool: `{ path? | url?, title?,
note?, show? }` (a path relative to its folder is fine; it must exist;
a url is at most 2,000 characters).
A pin of something already found is the same item, now pinned. `show`
asks the app to open it in the pane, so an agent shows Mike a mockup
there instead of running `open`. It's a `panelRequest` (see Showing
panels) with `panel: "highlights"` and `highlight` naming the pin, so it
opens when Mike is looking at the thread, now or later, and every pin
with `show` asks again: the same page pinned after an edit comes up
again. (It was a `show` flag on the item until 8 Nov 2026, which the app
only acted on the first time it saw it, and never for a thread it hadn't
fetched yet.) The app opens the pin as a file panel beside Highlights, fetching
the thread's highlights first if it hasn't got that one, then calls
`threads.panelShown`; one that's gone opens Highlights. The tool waits
up to 2 seconds for that, as `show_panel` does, and says which. A file
shown this way opens in the pane, including a project file. GPUI also
opens a web link in the pane for a show request, regardless of the
default for link clicks. Other link schemes do not open by themselves.
`unpin { id }` takes one off again.

The Windows desktop app refuses network shares and device paths before
probing a local file, including a hover card or file search. Its resolver
checks each link or junction without following it, refuses mapped network
drives, and holds checked names against replacement while
resolving. It normalizes dot segments before following links and refuses
ambiguous names ending in a dot or space. Local links to local files keep
working. Windows reads its local file previews and folder listings under
this guard, without asking the runner to resolve the raw path again; unsafe
child links remain visible by name without probing their targets. Local
pictures are decoded from a guarded byte snapshot in the background. Reads,
directory enumeration and editor saves reuse checked handles; ordinary
writers can keep a log or document open while it is previewed.
Folder thumbnails use guarded bytes too, and omit rows whose size couldn't
be checked. A Windows drag also checks the volume and file ID, so a hard
link swapped in at the same path isn't the file that was grabbed.

**The brief.** The librarian's look (see Projects) also answers with a
line or two on where the thread itself is up to, kept on the thread and
sent as `brief`. No extra model call: it's the same look.

### Worktrees

A repo can ask for each new thread to get a git worktree of its own
(docs/thread-worktrees.md has the why and the details). A patch file's
default export says so, beside its actions:

```ts
export default {
  worktree: {
    setup: "./scripts/setup.sh",    // run in the new worktree before the first turn; optional
                                    // (one script and plain words: see "Trusting a folder's patches")
    check: "./check.sh --quick",    // run by `tb land` before main moves; optional
    teardown: "./scripts/teardown.sh", // run in the worktree's root when the thread is archived
                                    // or deleted, before the cleanup; optional (as setup)
  },
}
```

The first patch in the thread's own folder chain with a `worktree` wins;
`~/.threadbear/patches/` and project folders never count. The repo is the
git toplevel of the folder holding `.threadbear/`, and its main checkout
is the one with `main` checked out. A malformed `worktree` (not an object,
or a `setup`, `check` or `teardown` that isn't a command) is the file's `error`.

A new thread in such a repo (from `threads.create`, `create_thread` or a
schedule, unless `worktree: false`) gets, before its first turn starts:
`git worktree add -b thread/<id8> <parent>/<repo>-threads/<id8> main` from
the main checkout (`<id8>` is the thread id's first 8 characters), a `cwd`
in the same subfolder of it, `setup` run in its root (an `action.run` with
`trigger: "worktree.setup"`, under the first turn; a failure is shown and
the turn goes on), and a few lines in the agent's appended system prompt
saying where it is and that `tb land` puts it on main. If the worktree
can't be made (a leftover folder or branch of that name, no checkout on
`main`), a `system.note` says why and the thread starts in the folder
asked for. The summary carries `worktree` from then on.

`tb land` rebases first (refusing straight away on a conflict), then takes
an OS lock at `threadbear-land.lock` in the repo's common git directory,
rebases again on the main it finds, and holds the lock through the check
and fast-forward. The CLI reads the patch's check after rebasing.
Other landings of that repo wait, even from
other CLI processes; exiting releases it. Those waiting are queued in
`threadbear-land-queue/` there, and the next holder checks them all
together with its own and lands them at once (docs/thread-worktrees.md,
"Landing together"). A failed grouped check prints its exit code and the
last 40 lines of output (up to 8,000 characters) before retrying smaller
groups; it only refuses an individual landing if that landing's own check
fails. A patch load error,
or a check that changes the branch or leaves changed or untracked files,
stops the landing.
The Land command action has an hour for its wait and check, rather than
the usual ten-minute command limit. The fast-forward names the checked
commit, so it cannot pick up a later, unchecked branch tip.

Hand-merges from borrowed worktrees also take this same lock before
rebasing and checking, and keep it through the fast-forward. A plain git
merge does not take the lock; it can invalidate a queued landing's check.
Rebased combinations always need validation again, even if the changed
files do not overlap. See docs/thread-worktrees.md for the command.

`tb land`, in the worktree, refuses with uncommitted changes, rebases on
main (a conflict aborts and names the files), runs `check`, then
`git merge --ff-only` in the main checkout (refused, and nothing changed,
if main's own uncommitted changes are in the way) and prints what landed.
It pushes only in a repo listed in runner.json's `pushAfterLanding`
(docs/thread-worktrees.md, "Syncing main with GitHub"). `--dry-run` stops
before main moves.

When the thread is archived or deleted, `teardown` runs first in the
worktree's root, whether or not the branch landed (an `action.run` with
`trigger: "worktree.teardown"`, outside any turn; for a deleted thread only
a notice if it didn't run or failed). It has the action timeout, past
which it's ended (SIGKILL if SIGTERM doesn't do it), and a failure is
shown but doesn't stop the cleanup. It runs once per archive, and only
while the folder is still the thread's own worktree on its branch, not a
link to somewhere else. Then a
worktree whose branch is on main
(or has nothing of its own) is removed with its branch; otherwise both stay,
with a `system.note` saying how to land or drop them. A thread whose
worktree was removed gets a fresh one with its next message, made from main
as a new thread's is (same branch name, the patch's setup run), with a note;
only if none can be made (no patch asks for one, or making it fails, which
is said) does it carry on in the main checkout. One whose
worktree stayed carries on in it, and its next turn says (to Mike and the
agent) that the teardown ran, so what setup made may be gone.

## Showing panels

An agent puts one of the app's panels in front of Mike with the
`show_panel` tool, `{ panel, where? }`, when what he should look at is a
panel rather than a file or a link (those are `pin` with `show`). It opens
the panel, or brings it to the front wherever Mike put it. It never moves
or resizes a panel that's open: Mike's layout is his.

`panel` is `highlights`, `browser` (`threadbear.browser`) or `patches` (the thread's own; Patches only when
it has patches), one of the thread's `panels` by id or title (any case),
or `usage`, `updates` or `connectors` (the app's Usage, Updates and
Connectors panels). `reload: true` loads a
web panel's page afresh as it's shown, for an agent that has just changed
it (a patch's page served from its folder, say). `where`
says where a closed one opens: `tab` (a tab beside the thread, which
closes again when the main panel moves on, as a review's does), `left`,
`right`, `top` or `bottom` (along that side of the window), or `window`
(a window of its own). Without it, a closed panel opens where the app
would put it: a thread's panels beside its other open ones, else down
the right; Usage, Updates and Connectors under the threads list. An open panel
ignores `where`.

```ts
type PanelRequest = {
  id: string            // the request's own id
  panel: string         // "highlights", "patches", "usage", "updates", "connectors", or one of the thread's panels' ids
  title: string         // the panel's name: "Highlights", "Convex"
  where?: "tab" | "left" | "right" | "top" | "bottom" | "window"
  highlight?: string    // pin with show: the pin to open (panel is "highlights")
  reload?: true         // show_panel's reload: a url panel's page is loaded
                        // afresh (from its own address) as it's shown
  at: string            // when the agent asked
}
```

The runner checks the name (an unknown one is the tool's error, listing
what the thread has), keeps the request on the thread as `panelRequest`,
replacing an older one, and sends the summary. The app shows it once Mike
is looking at the thread: the app is in front and the thread is the one
in the main panel (a thread open in a panel of its own doesn't count, as
the side panels follow the main one). That's straight away if he already
is, or else when he next opens the thread or comes back to the app. Then
the app calls `threads.panelShown`, which clears it. A message from Mike
(typed, or from his phone; not a runner, schedule or agent message)
clears it too: he has seen the reply it went with. The tool waits up to 2
seconds for `threads.panelShown`, so its answer says whether Mike has the
panel in front of him now or will when he next looks.

A request naming a pin waits for a successful highlights answer requested
for that pin before a missing pin falls back to Highlights. Other pane or
thread updates and failed fetches leave the request waiting; later fetches
from a busy turn do not hold back the answer it needed.
Transient fetch errors are retried while Mike is looking at that thread.

During a handover the request stays with the thread on the runner that
has it, and the primary passes `threads.panelShown` on as it does any
thread's request.

`tb show-panel <threadId> <panel> --json` exposes this to local tools through
the authenticated `threads.showPanel` RPC. The primary checks the Mac app's
connection before forwarding to a draining runner. An unavailable app leaves
no request. An accepted request can be pending without changing the selected
thread, and its `shown` field says whether the app already acknowledged it.
The Mac app advertises `browserPanel: true` in `hello`, as does the GPUI app
on a Mac; a Browser request
returns unavailable for older apps that cannot promise this handoff path.

BrowserBear uses this only for `handoff` of a page in the agents' browser, which
has no in-page pill: the page's window comes to the front and the Browser panel
shows it marked Your turn with Done, including when the panel wasn't previously
open. The Mac app also opens Browser when its selected thread has a tab marked
Your turn. That waiting tab survives the one-shot request being cleared by a
message, so a later return to the thread still shows the handoff.

### The Browser panel

The Mac apps' Browser panel (Swift's `AgentBrowserPanel.swift`, GPUI's
`desktop/gpui/src/agent_browser.rs`) uses BrowserBear's existing private Unix socket
(`~/Library/Application Support/BrowserBear/browserbear.sock`). It lists the
pages a thread is using, each with a still and a Show window button. It doesn't
stream pages or send input to them (since 8 Nov 2026): the page is used in its
own real window, in the agents' browser (Helium) or in one of the user's Chrome
profiles.

- `panelState` reports connected Chrome profiles and the pages in them that
  ordinary BrowserBear commands associated with threads. Pages in the agents'
  browser come from `agent/tabs.json` in BrowserBear's folder, which also names
  the browser (`browser`).
- `{cmd:"panelStill",thread,args:{tab,profile,width}}` returns
  `{data,at}`: a small base64 JPEG of the page, or `data: null` when there's
  none just now. BrowserBear refreshes it at most every 3 s in the agents'
  browser and every 20 s in a Chrome profile (its debugger keeps Chrome's
  "started debugging" bar up), and never takes one of a page handed to the user
  in their own Chrome.
- `{cmd:"panelShow",thread,args:{tab,profile}}` brings the page's real window
  to the front.
- `markDone {tab}` is the Done button for a page waiting on `handoff --wait`.

BrowserBear checks that the thread owns the page in that exact profile (the agents'
browser is `agent-chrome`), as the same tab number can be in two. Replies use
`{id,ok,result|error}`. No cookies, passwords, OAuth tokens or browser profile
files are read or imported, and stills stay in memory on this Mac. Both sides
ignore fields they don't know.

### Named Browser profiles

The embedded Browser can open a named persistent profile selected for the
conversation. Its metadata is only an app identifier, a bounded display label
and an owner. No path, storage name, cookie, site content, credential or
plaintext state is part of the named-profile contract.

The app keeps one named-profile controller, lazily initialized from the
canonical Browser profile root. It restores the named catalog without opening
every context. The launcher/default context and temporary (`isolated`) tabs
keep their existing behavior; a named request never falls back to either.

- A conversation sees only named persistent profiles owned by `app` or by
  that conversation. They are ordered by exact display label, then stable id.
- Selection is exact by opaque id or exact display label. A missing or
  ambiguous name is refused.
- The conversation owner is the default owner of a profile it creates. The
  profile metadata is written before the catalog changes; a failed write leaves
  no profile behind, and a refused catalog add restores the previous metadata.
- The selected id for each conversation is persisted in an owner-only private
  file under the same root. On startup only a known, permitted id is restored.
  It gets a new reference generation, and its next page gets a new profile
  lease. An unknown or foreign saved id is reported and never opens the
  default Browser profile. When the named catalog itself can't be read, the
  saved selection is still kept so a new tab is refused rather than silently
  opened in the normal context.
- That selection is the conversation's explicit default for newly created
  tabs, marked with a star in the Profiles menu. It is not a global default,
  not inferred from the last used tab, and never rebinds an existing tab. The
  Normal tab entry and the adjacent plus button still exist: Normal always
  opens the existing normal context, and plus uses the named default only when
  the conversation explicitly set one.
- Renaming changes exactly one bounded display label in the catalog and its
  metadata file. The app-minted id, its derived storage name and all site data
  stay unchanged, so open and saved tab references keep working.
- A profile selected by a conversation or held by a live Browser page is
  referenced. Removing it while referenced is refused, including while it is
  the conversation's default or another conversation's saved selection.
  Confirmed removal is metadata-only: it atomically writes the next metadata
  file, then removes the catalog entry, and restores the previous file if the
  catalog refuses the change. The profile directory, cookies, site storage,
  cache and any other browser data are kept on disk. Deleting them would first
  need no selection or lease, no cached `RequestContext`, CEF's browser process
  to have closed the context and its files, and the derived path to resolve to
  one real directory directly under the checked root with no symlink. Those
  conditions aren't provable here while CEF may still run, so no directory is
  removed.
- Profile management changes no prepared page: the named open still waits for
  CEF's context readiness, rechecks the tab control epoch and binding, and
  forwards exactly that tab's one file host through `PreparedPage::open`.
- Direct tools and other channels accept only an opaque profile id for a
  profile the conversation may use. They do not accept paths, storage names,
  labels as keys, cookies, credentials or plaintext state. A foreign private
  profile is refused, never replaced with the default profile. There is no
  agent rename, delete or cleanup tool; profile management is person-initiated
  in the app.

If a person changes a tab while an agent's named open waits for the
context, the pending agent open is refused. The person's tab and most
recent navigation are kept.

The Browser pane's Profiles menu opens a new tab in the normal context, a
temporary context where supported, or a named profile available to the
conversation. Creating a named profile there also opens a new tab bound to
that profile. Selecting a profile for a new tab does not rebind any existing
tab. The menu's Manage named profiles submenu renames a profile, sets or
clears the conversation's default for new tabs, and opens the confirmed
metadata-only removal. If the named catalog is unavailable, normal and
temporary entries remain usable.

On macOS, the Profiles menu can also open the selected page's current HTTP(S)
address in a fresh tab under a different named profile in this conversation.
The choice is tied to the page and document the menu was opened for. If
another tab is selected, a navigation commits, or an agent mutation is in
flight, the app refuses the choice. The original page and draft stay open.

This contract still reads no cookie, site storage, password or credential,
and imports no account or cookie data. The separate person-only site-data
reset below is the only profile data operation this contract adds; the CEF
prerequisites for the remaining conditional DAT-01/03 work stay recorded in
`desktop/core/src/browser_data.rs`, and profile management neither exposes
them nor weakens them.

The direct Browser route exposes the same access narrowly:

```ts
// browser_read
{ action: "profiles" }
// -> { status: "done", profiles: [{ id, label }] }

// browser_act
{ action: "create_profile", label: string }
// -> { status: "done", profile: { id, label } }

{ action: "open", url: string, profileId?: string }
// -> { status: "done", tab: string } (the usual legacy shape)
```

- `profiles` lists only the conversation's permitted named profiles, in the
  controller's label/stable-id order. It changes neither the selected tab nor
  the displayed pane.
- `create_profile` takes only a bounded label. The app mints the opaque
  `id`, owns it for that conversation, persists it, and changes no displayed
  pane. It imports no cookies or storage and clears nothing.
- `open` may carry `profileId` or `isolated: true`, never both. The named tab
  is permanently bound to that context instance: changing profile opens a new
  tab with a new tab id, rather than moving the old page. Browsing within the
  named context is ordinary Browser browsing.
- A named context is usable only after CEF reports it initialized. The first
  open for a profile waits for that report before making the page; concurrent
  opens for the same profile share the one context and its readiness. The page
  starts at `about:blank`, and the requested URL loads only after the tab, its
  profile lease and generation, the conversation and the window are still
  current. A deadline, a closed tab or thread, a closed window or a cancelled
  direct request releases exactly that lease and opens no page; a cancelled
  request never loads its URL.
- Only a known, permitted named tab is restored. A missing, foreign or
  corrupt named reference drops the saved tab; its URL must never open in the
  default context. A restored tab selected on startup waits for its context
  the same way, so its first draw needs no user retry.
- A corrupt named metadata file fails `profiles`, `create_profile` and
  `open` with `profileId`. Ordinary `open` and `open` with `isolated: true`
  keep working through the existing default and temporary contexts.
- No request mutates the global/default profile. Errors name no other
  conversation's profiles or metadata.

### Resetting one Browser origin's site data

The GPUI Mac app's Browser tab bar has a person-only **Reset site data**
action for the selected ordinary Browser page. It is available only on a
finished HTTP(S) page whose exact profile binding is exclusive: a temporary
(isolated) tab, or an app-owned named profile with exactly this one live tab.
The launcher/default context and a profile with any other live tab are
refused. The action reads no URL, origin, path, cookie, credential, storage
key or DevTools command from a caller.

Choosing it opens a separate confirmation naming the committed origin and
the profile label. It lists what clears and what stays. The person confirms
in that dialog; cancel sends nothing. One tab has at most one confirmation or
command in flight: a second click is disabled and refused as busy, and the
dialog's OK cannot start a second send. Before sending, the app rechecks the
same selected tab, Browser page, main frame, document, load counter, address,
committed origin, control generation and profile lease instance, and that the
profile is still exclusive. It rechecks all of them after the reply. A change
before the command means no command; a change after it, a missing reply or a
timeout is reported as unconfirmed, never as success.

The fixed command is the page session's
`Storage.clearDataForOrigin` with exactly:

```json
{ "origin": "<the committed HTTP(S) origin>", "storageTypes": "local_storage,indexeddb,service_workers,cache_storage" }
```

The page's CEF `RequestContext` selects the profile, so the command stays in
that context. The storage types and the method are constants in the app; no
page script, Runner request, agent tool or person input can add or replace
one.

Cleared for that exact origin and profile:

- local storage and session storage (`local_storage`; Chromium 156's mask
  includes both, and `ClearData` calls `DeleteLocalStorage` and
  `ClearSessionStorage` for the exact first-party storage key);
- IndexedDB (`indexeddb`);
- service workers (`service_workers`);
- Cache Storage (`cache_storage`).

Not cleared:

- cookies; DAT-01 owns exact cookie operations, not this action;
- passwords and credential material; SEC-06 owns those;
- the HTTP disk cache. CEF 156 exposes
  `RequestContext::clear_http_cache()` for the whole context, not one origin,
  and this action never calls it. `cache_storage` above means the web Cache
  Storage API, not the HTTP cache;
- code/shader caches, file-system storage, WebSQL/AppCache, storage buckets,
  shared storage, interest groups, media licences, HSTS, permissions,
  history, downloads and autofill.

The command is Chromium's `Storage.clearDataForOrigin`
(`content/browser/devtools/protocol/storage_handler.cc`, pinned Chromium
156.0.8078.100): its fixed types map to the storage-partition masks, and it
creates a first-party storage key for the exact origin. CEF 156's public
`RequestContext` API has only `clear_http_cache()`, so the app does not claim
a per-origin cache clear. A signed CEF run with separate disposable profiles
is still required before this product path is called verified; the policy
fixture alone does not prove Chromium's storage deletion.

### Human inspection of a Browser page

The GPUI Mac app's Browser tab bar has a compact bug button for **Inspect** on
the page on show. It is a person's menu action only. It calls CEF's pinned
`CefBrowserHost::ShowDevTools` for that exact browser host; closing it calls
`CloseDevTools`. CEF opens its inspector in its own window, associated with
that one browser. There is no remote-debugging port, socket, CDP request, page
script bridge or Runner request behind it, and no new `browserDirect`
operation. No agent can call it, and it approves nothing.

CEF installs the DevTools browser host synchronously when the open is allowed,
so the app reads `HasDevTools` immediately after `ShowDevTools` and claims the
inspector only when that association exists. `CloseDevTools` calls
`TryCloseBrowser` and then clears CEF's weak pointer; `HasDevTools` stops
witnessing before the frontend window has necessarily finished tearing down.
The app releases the agent gate at that point and leaves the remaining window
destruction to CEF. It adds no second lifecycle or UI system for it.

The button is enabled only for a committed HTTP(S) document in the selected
ordinary Browser tab. A loading page and the requested tab's initial
`about:blank` are refused rather than treated as the requested page. It is
also refused for a tab that is not selected, a closed tab, a non-web address
and every page that was not made as `PanelKind::Browser` (a sealed preview,
the Convex dashboard and a patch panel). A named Browser profile's tab
follows the same rule once its document is committed. An inspector already
open stays closable after its page navigates or starts loading.

While that page's inspector is open, `browserDirect` operations for the same
tab are refused, and operations already waiting for it are invalidated. An
opening is also refused while an agent command is already active on that tab,
including a read or a page wait, so the two cannot share the DevTools session.
A waiting page wait observes the inspector gate before its next probe. Other
tabs are unaffected. This is a separate gate from the person's Take control:
closing the inspector releases the gate and does not leave the tab controlled.

Switching tabs, closing the tab, hiding Browser, showing BrowserBear's Agent
tabs or leaving the conversation closes the inspector once that page is no
longer placed. The close uses the pages' existing per-frame placed stamp, not
the transient menu, popover or dialog cover marker, so a menu over the page or
a resize does not close it. The inspector sees the page, not the app's chrome,
another tab or another conversation's page. What the person sees in it stays
in that CEF window; the app and the Runner receive no page contents from it.

### Picture in picture of a Browser page

The GPUI Mac app's Browser tab bar has a compact picture-in-picture button for
the page on show. It is a person's action only: no Runner operation, page
script, raw CDP request or agent can open or control the window. The button is
enabled only for the exact selected ordinary Browser page, and the click
rechecks that selection before it opens anything.

It is a sampled image, not an interactive live view. The app captures the
selected page's committed HTTP(S) document through the same CEF screenshot
route, protected-input checks and `CaptureLease` as the existing image capture,
bounds the frame
(4 fps default, 1 fps after an unchanged still, JPEG quality 70 with one
quality 40 retry, 2 MiB / 8192-edge / 16 MP caps), skips unchanged JPEG bytes,
and draws the result in a separate nonactivating floating GPUI window. The
source tab is not moved, reparented, selected or hidden; its placement,
foreground tab, AppKit keyboard and draft stay as they were. The T3 Code
content-size fit is reused for the image window, not for the live page.

The window and capture end when the window closes, the source tab closes, its
conversation is removed, or the page navigates or starts loading. Capture is
refused or stops while the page is protected (human control, page comment,
inspector, an unconfirmed earlier mutation, or native keyboard focus) or an
agent command is in flight. A navigation, close or protection change never
shows a stale frame.

The automation-only app seam is `webPanel` with
`do: "picture-in-picture"` and
`operation: "route" | "sample" | "close" | "status"` for an exact
`browser:<thread>:<tab>` key. `route` and `sample` open no window:
`sample` returns the actual bounded still's format, width, height, byte count
and quality. That is the safe `THREADBEAR_KEEP_BEHIND` fixture. `open` is not
part of the automation seam; the floating native window is verified separately
on a visible isolated Mac.

### Direct control of embedded Browser tabs

On a local Mac runner with the matching GPUI app, the agent tools can operate
a thread's embedded Chromium tabs. The visible tab and the command target are
independent. Listing returns opaque tab IDs, safe display URLs and titles,
and the visible tab when there is one. Replies from opening a tab include its
ID. All other operations take the ID explicitly. No command selects a tab,
focuses a window or sends input to the OS. Switching to a different tab in the
pane leaves the original tab and its page alive. Closed IDs are never reused
in that app session. The app reports an explicit capacity error instead of
evicting an open tab.

Tools include listing and snapshotting, opening and navigating, clicking,
filling ordinary text fields, scrolling, capturing the page, and handing
the tab to the user. A snapshot carries bounded visible content and opaque
element references tied to the requesting thread, tab, document and snapshot.
A stale or foreign reference fails before dispatch. Hidden, disabled, sensitive
and unsupported controls can't be activated with a reference. A page's own
content and returned screenshots are untrusted input. Browser commands do
not expose generic evaluation, arbitrary DevTools methods, profile storage or
browser credentials; the only profile metadata is the narrow named list above.
Only HTTP(S) pages are eligible. An agent action never
opens a native file chooser, download, external application or surprise window.
An embedded upload is admitted only after the typed `file_offer` Browser
operation resolves one fresh top-frame snapshot reference to the exact visible
file input through the existing native ownership, viewport, hit-target,
selected-page, document, origin and deadline gates, then asks the existing
internal `threadbear-direct` control action for the admitted ref's actual
`HTMLInputElement` from that runtime's own refs map. There is no
coordinate-to-backend lookup and no second isolated world, so a different node
at the same point cannot be substituted. A child-frame observation never
publishes a file-input reference. The top-frame snapshot's file row carries only a
redacted label, its ref, `type: "file"` and `multiple`; click and fill stay
false and no value, path, filename, FileList or raw HTML is returned.
The app shows its own visible one-use offer for that exact tab and document,
and only the descriptors the person's ordinary native picker returns can
become one-use grants. Immediately before assignment the app revalidates the
same live page, document, selection, control generation, frame, origin,
deadline and remote object synchronously before sending one fixed
`DOM.setFileInputFiles` to that object. No caller function or selector is
evaluated, and the agent never supplies a
path, picker result, object id, generic DevTools method, file content,
approval, submit or alternate input. A person has the normal chooser lifetime
to decide. After an assignment is sent, the staged private copies stay with
the document until it changes or closes, including when the reply is lost.
A second offer on that document is refused while those copies are live. A
directory input, hidden page or unfixed document is refused before any
mutation. The standard `click`/`fill` routes refuse file inputs and download
links.
An owned download starts with `download` and one fresh
top-frame link reference; it takes no URL, path or byte count. Starting it
takes the same page-change gate as a click, while `download_status`,
`download_save` and `download_cancel` stay outside that page gate. The app reads
the page's own same-origin link, and the first single frame-owned response's
`Content-Length` becomes the exact size within an app-owned cap. A missing,
ambiguous, cached, non-attachment or active-MIME response is refused, and no
HEAD or replay is made. Start returns an opaque receipt and an opaque artifact
id. `download_status` takes that receipt on the same tab and is pure: it
reports `active`, `completed`, `failed` or `cancelled`, and never takes,
moves, registers, consumes or changes a permission. A completed file is
finalized only by `download_save` in the write-authorized tool, with
`save: true`, the same receipt and the same artifact id on the same owner,
tab, page and document. That action hands bounded bytes to the Runner, which
writes them once through the existing Browser conversation media store and
returns only an opaque `browser-download-...` artifact id. Status and save
never carry a staging path. The save action first returns the staged
`completed` receipt and its `browser-dl-...` artifact; the Runner then reports
the final `saved` state in its own `browser-download-...` id space only after
that store has the attachment. `download_status` never reports `saved`.
`download_cancel` takes the same receipt and cancels only that
transfer. An unaccepted completed file expires with the app-owned transfer
lifetime and is removed by the existing retention. A receipt or artifact from
another thread, tab, page, document or load is not permission.

When the user is using a tab or marking the page for a comment, agent
mutations fail before dispatch. A handoff only affects its target tab. It
invalidates earlier requests and waits for a dispatched mutation to settle
without raising the window. New capabilities can queue up to four mutations
per tab, in arrival order. A queued mutation must still refer to the same
page, document, input count and ownership generation at dispatch. An
observation can fail with a busy reason if a consistent read is unavailable.

Read and mutation tools keep the thread's existing provider permission
policy. The same runner maps its Claude MCP and Codex tools to one typed
command path. Browser notifications are delivered privately to a single
verified desktop connection, scoped to a request ID, thread, tab and
deadline. The desktop advertises `browserDirect: 1` in its hello. The Runner sends
`desktop.browserCommand` to one recipient and can send
`desktop.browserCancel {id}` to it. GPUI finishes with
`desktop.browserComplete {id,result}` on the original connection. Results
can only settle that request once. Runner diagnostics do not record page contents or inputs.
The app checks the active document, element and ownership again at dispatch.
Disconnect, app replacement and ambiguous mutations never cause a replay.
A failure before dispatch is distinguished from an unknown result after
possible execution.

The owner desktop can also advertise `browserDirectOps` in hello. This is an
optional list of supported extensions on that connection. The runner sends
an extension's commands only to an attested app which advertised it, and
otherwise returns `not_executed` without dispatch. Older peers still use
`browserDirect: 1` and the original operations and response shapes. The
`named_profiles` capability covers `profiles`, `create_profile` and `open`
with `profileId`; without it those requests are `not_executed`, and ordinary
default and `isolated` opens keep their original shapes. The `highlight`
capability covers the ref-bound `highlight` and `clear_highlights` actions.

An `open` starts an installed Chromium runtime on demand and waits within
the original request's deadline. With the `open_wait` capability the runner
gives that request up to 70 seconds and the desktop stops waiting at least a
second before the deadline. Other commands retain their own original
budget. Until the runtime is ready, a request has no tab. The desktop
checks cancellation, thread lifetime, connection, and deadline before
allocating the tab. Distinct opens may each create a tab. A repeated delivery
of the same request cannot create another tab.
A missing or failed runtime returns a reason and does not open an external
browser. The successful result retains the existing `{status:"done",tab}`
shape and the resulting tab remains in the background.

The `history` extension adds a mutation with explicit `tab` and `operation`.
Operations are `back`, `forward`, `reload`, `reload_without_cache`, and
`stop`. The operation targets that tab's current page and obeys the same
human control and handoff guard. Back and forward require an available
history entry. A reply of `{status:"done",tab}` confirms dispatch, not
completion of a subsequent load.

The `observe` extension adds a read action with an explicit `tab`. It
returns the same protected text and snapshot-scoped references as
`snapshot`, plus bounded element roles and available control states. It
retains the same document and secret-screen checks. A legacy `snapshot`
continues to return its original fields.

The `wait` extension waits in a single tab for `ready`, a `url` match
against its safe display URL, a `text` match, or an `element` label or
role. Non-ready conditions take a bounded `query`. It returns
`{status:"done",matched}` within `timeoutMs`, up to nine seconds. A wait
does not replace the latest snapshot or block input while idle. Protected
page text cannot be used as a match source. A closed tab or changed
connection ends the wait without dispatching any page mutation.

The `form_input` extension adds `select` by exact option values,
`set_checked`, `clear`, `scroll_into_view`, and `scroll_container`.
These are page mutations that take a current element reference from the
specified tab. Use `observe` for select and scroll container references.
Changes that have already reached page handlers but cannot confirm their
result return `outcome_unknown`. These commands do not move native focus
or use OS input.

The `capture` extension reads a PNG or JPEG from a named tab with an
optional `clip` of `{x,y,width,height}` in viewport CSS pixels. A clip
must fit entirely inside the viewport. The reply includes the image
format and actual pixel dimensions. A capture discards a frame if the
page, viewport, protected-value check or ownership changes during the
read. The original `screenshot` reply still returns a PNG.

Persistent captures are a write, so they live on `browser_act`, not
`browser_read`. `browser_read`'s `capture` and `capture_full_page` never
store anything and have no `save` field. `browser_act` takes the same
capture actions with `save: true` required: it goes to the user as an
ordinary write outside Full access, and a stale `browser_read` save form
can never write. The Runner validates the flag, removes it
before sending the command to the desktop, and keeps the save decision only
on its own pending request. A saved capture still returns the original
`image` unchanged and adds:

```ts
saved:
  | { status: "saved"; artifact: {
      id: string; mediaType: "image/png" | "image/jpeg";
      width: number; height: number; bytes: number
    } }
  | { status: "not_saved"; reason: string }
```

The artifact is Runner-owned and opaque: no filesystem path, temporary
path, desktop-supplied artifact or sharing URL is returned. The desktop
cannot assert that an artifact was saved. Saving is performed only for a
plain successful result of that same request ID from the original
attested desktop connection, while the thread, tab, permission and
request are still current and before the request deadline. It uses the
existing bounded image payload and the same media quota as other
non-Full-access picture additions. If saving is refused, unavailable,
too large, cancelled or expired, the capture remains `done` with its
original image and `saved.status` is `"not_saved"`; no path or newly
persisted artifact is returned.

A saved image can be read back later with `browser_read`
`{ action: "artifact", id }`. The Runner derives the filename from the
opaque content-addressed ID under this conversation's own media root,
reads it without following a link, and checks its owner, mode, size, hash
and image signature before returning the same `image` and artifact facts.
A PDF artifact ID returns its facts only, never bytes. The action is
read-only, scoped to the conversation that saved it, and accepts no path;
no tool lists artifacts, so an ID comes from the capture that saved it.

The `diagnostics` extension reads bounded console, network and completed
action metadata from one committed Browser document. Each stream reports
the count of older entries it dropped. Console text, full request paths,
query strings, headers and bodies stay inside the browser. The observer
clears its retained metadata and request correlation on navigation.

The `dialog` extension reads a pending dialog's ID, kind and origin for
one tab. Page-provided dialog text and input defaults stay inside the browser.
`answer_dialog` settles that exact dialog once, out of the input queue so
it can release the original action. A tab handoff, an expired offer, close
or navigation retires the offer. This is separate from native authentication
and file pickers.

## Browser site and OS permissions

A site permission is a person-only decision on the selected Browser tab, not
a Browser tool operation and not an agent grant. CEF supplies the native
`requesting_origin`, media or prompt bits, and browser/frame identity. The
app binds one pending request to the live page, document, profile binding and
ownership generation. Patch, Convex and Preview contexts are refused; Preview
keeps its existing `Permissions-Policy` denial.

The person answers once, from the Browser bar. The bar's label names every
permission bit in the request, so one Allow cannot grant a hidden second
permission. Before any grant the app rechecks the selected tab, request id,
page, document, profile, canonical origin and generation. A handoff,
navigation, close, timeout, stale answer or different profile/origin denies;
a second answer cannot settle the callback. Leaving the selected tab revokes
the page's short-lived media leases. For other CEF prompts the visible Allow
and Block choices apply to the displayed origin in the current Chromium
profile. Chromium may remember that choice in a named profile. Automatic
cancellation dismisses the prompt without saving an Allow or Block setting.
An agent cannot answer the prompt or change a site permission. Chromium
denies notification requests in off-the-record profiles before any Browser
prompt can appear.

For camera and microphone, the app reads AV authorization status per device.
Only `Authorized` grants immediately. After the person explicitly chooses
Allow, a `NotDetermined` requested device may raise one OS authorization
request through the app bundle’s usage descriptions. After every asynchronous
prompt the app re-reads both device statuses, so a device revoked while the
other prompt was open cannot ride along as stale `Authorized`. The async
answer carries the token for exactly the pending callback, and the page
revalidates the same thread, tab, page, document, profile, origin and
generation immediately before settling it. Denied, Restricted, Unavailable
and unknown status stay denied, and a denied device does not start a second
prompt. Camera and microphone are separate; desktop capture is outside this
route. If the OS answer is unavailable, the read-only status path refuses
rather than claiming success.

The automation fixture may inject only that known OS decision at the last
answer seam or inspect the stored native decision. It does not bypass the
page checks, and it is absent from production builds.

## Browser HTTP authentication

An HTTP authentication challenge is a person-only decision in the selected
Browser tab, not a Browser tool operation and not an agent write. CEF 156's
`RequestHandler::GetAuthCredentials` runs on the IO thread and supplies the
native `origin_url`, `is_proxy`, challenger `host` and `port`, `realm`, the
authentication `scheme` (`basic` or `digest`), and a single-use
`AuthCallback`. `cont(username, password)` or `cancel()` may be called later;
CEF's `AuthCallbackImpl` posts a continuation from another thread back to its
UI-bound task runner (`libcef/browser/net_service/login_delegate.cc` at
`e603d97d`).

The app holds at most one challenge per Browser page for 60 seconds, bound to
the live page, live main-frame document identity, profile binding and
ownership generation. Only a visible, selected `Kind::Browser` page can show
the bar. The bar shows the canonical origin and authentication scheme only;
the realm is page text and is not read, stored, logged or displayed. The
person types a username and a password into the bar's own masked fields. No
agent operation, Runner request, page script or automation path in a
production build can fill them.

Production credentials are HTTPS only. The one HTTP path is the signed-CEF
fixture's exact `127.0.0.1`/`::1` loopback origin. That exception exists only
in a build with the `automation` feature and only when the test launcher sets
the fixture token, synthetic username and synthetic password; a production
build and an automation build without that launcher both require HTTPS. The
fixture's answer seam accepts only the launcher's token, those exact synthetic
values, the exact local Basic request id, and the selected page's own origin.
It is not a Browser tool, Runner request or public automation operation.

The automation fixture may answer with those synthetic values at the same
last seam, and its input is absent from the protocol. The values are never
written to a page, dump, log or file by the app.

Before a credential reaches CEF, the app rechecks the selected tab, request
id, page, document, profile, canonical origin and generation. A navigation, a
tab switch, a replaced or hidden page, a close, a timeout, a stale request, a
proxy challenge, a foreign origin, an invalid URL or an unsupported
authentication scheme cancels the callback. A second answer cannot settle it.
No credential is written to a profile, artifact, settings file, transcript,
log or dump.

The embedded CEF process routes login challenges through its own client
handlers. The app extracts the origin of the native request URL for
comparison and discards the rest. CEF's callback has no frame, request,
method or body. The app therefore
proves only that the challenge's origin is the live top-level document's
origin and that the challenger host and port are that same origin. A
same-origin child frame or subresource is indistinguishable from the top
document. This is not a top-frame-only acceptance: the bar may appear for a
same-origin child or subresource challenge, and no UI or protocol text claims
otherwise. Such a challenge still cannot receive credentials for another
origin. If exact frame or request authority is required, the bounded
alternative is the `BrowserOnly` evidence path, which cancels every challenge
instead of offering the bar. This source limitation is deliberate and is not
papered over with a guessed frame or page URL.

On the local Mac Runner, `dev_servers` lists TCP listeners for live agent
processes owned by the conversation. The result carries an opaque server
ID and a loopback URL. `open_dev_server` verifies that ID against fresh
process and socket results before using the existing embedded Browser open
route. These operations take no PID, host, port or path from the model.

There is no stop operation for these servers, and no typed or catalog route
that signals one. The Runner records the agent CLI it started and derives live
descendants from the process table; it has no exclusive launch handle for an
individual server, so a discovered PID, port, path, group or name cannot be
authority to signal. The capability stays absent until a first-class,
per-conversation instance handle can prove the exact live process start and
stop only that instance, leaving the agent, unrelated listeners and other
worktrees alone.

The `environment` extension changes one embedded tab's viewport emulation,
device preset, color scheme, reduced motion, offline state or explicit
location override. It uses the same input ownership and queue as other
mutations. Emulation dimensions describe the page. The app's panel retains
its own resize behavior. Screenshots discard a frame if the panel layout
or the emulated page changes before capture completes.

The extension also accepts native Browser page zoom for one tab:

```ts
{"setting":"zoom","factor":1.25}
{"setting":"reset_zoom"}
```

`factor` is a finite CSS factor from 0.1 to 10; 1.0 is the same as
`reset_zoom`. This is Chromium's own page zoom, not a CSS transform or a
page-scale override: the CSS viewport, effective device pixel ratio, media
queries and pointer coordinates behave as they do under ordinary browser
zoom, and focus is not moved. `reset_zoom` restores the page's configured
default zoom level, which is 100% unless a default is set. A screenshot
crop and a selected target stay in the page's CSS coordinates: the layout
maps them through the tab's zoom and current pane size, and a capture is
discarded if the page or pane changes before it is read.

Zoom is page-local only when the tab owns its CEF storage partition. The
typed environment takes that fact from the app, never from the agent's
request. The supported case is a tab opened with `isolated: true`, whose
temporary CEF context belongs to that tab alone. The ordinary shared
Browser context and every named profile are refused with `not_executed`
before dispatch, with the reason that native zoom would change every
same-origin tab in that partition. Nothing is changed on the refused tab
or on another tab. A zoom request is also refused before dispatch while a
capture holds the page, while the page is loading, during human review, or
once the deadline has passed or the tab has closed. If the tab closes or
the deadline expires after dispatch, it reports `outcome_unknown` rather
than claiming the zoom. Zoom changes only the view: it does not read field
values or bypass the existing protected-value and human-review gates.

The command completes only after the host reports the actual zoom level it
applied. For `zoom` that is the requested factor; for `reset_zoom` it is
the configured default. A mismatch returns `outcome_unknown` and leaves
the environment unsettled, rather than claiming a zoom the page did not
take. The existing `Shared::apply_zoom` load hook re-applies an owned
level, and the typed environment's `resync` sends it after a failed or
dropped change.

The technical limit is in the pinned CEF and Chromium sources. CEF
`e603d97` `libcef/browser/browser_host_base.cc` `SetZoomLevel` delegates
to Chromium's `zoom::ZoomController` and maps level 0.0 to
`GetDefaultZoomLevel`. Chromium `156.0.8078.100`
`components/zoom/zoom_controller.cc` uses
`HostZoomMap::SetZoomLevelForHost` in the default mode; only
`ZOOM_MODE_ISOLATED` or an existing temporary zoom uses
`SetTemporaryZoomLevel`, which is per tab. `HostZoomMap::Get` in
`content/browser/host_zoom_map_impl.cc` is per storage partition. CEF's
public `include/cef_browser.h` exposes `SetZoomLevel` but not
`SetZoomMode`, and `CefRequestContext::CreateContext(other)` in
`libcef/browser/request_context_impl.cc` reuses the same
`CefBrowserContext`, so it does not isolate zoom. Only a separate
in-memory context, as the temporary Browser tab already has, does. The app
therefore uses the real native path for a certified temporary tab and
refuses named and shared contexts rather than substituting page scale,
device-metrics scaling or CSS zoom.

The `inspect_elements` extension reads a bounded semantic view of the same
embedded document. An unscoped `tree` can be read directly. Scoped trees and
element reads use refs from the latest successful snapshot on that tab.
`locate` returns a unique existing ref or the number of ambiguous matches.
`get` and `is` accept only named properties and states. The read neither
focuses nor scrolls the page. Arbitrary DOM selectors, raw HTML, and hidden
frame contents are outside this operation.

`tree` accepts `openShadow: true` to enter open shadow roots explicitly. A
closed root, or a page whose closed component cannot be checked, refuses the
read rather than treating it as ordinary DOM.

The `frames` operation reads admitted child frames of the same embedded
document. It is observation-only: it returns a bounded opaque `frameRef`, a
depth, redacted lines and roles, and counts of refused frames. It never
returns a frame URL, security origin, document id, element ref or action. A
same-origin child frame is read in its own isolated world. The document
identity is Chromium's `loaderId` and the frame identity is its separate
`Page.Frame.id`; a same-URL child replacement therefore changes the document
identity and invalidates the old `frameRef`. Cross-origin and out-of-process
frames, opaque origins, provisional or detached frames, invisible frames and
closed shadow or protected subtrees are refused. A child frame is never
reported through the top frame's text or refs, and a stale or foreign
`frameRef` is refused without falling back to the top frame. A `frameRef` may
be passed to `tree` for one unscoped, read-only semantic tree; child-frame
element refs are not available for actions, and that includes file inputs: a
child frame's file control never gets a ref or file metadata. The normal
`observe` read also includes open shadow roots, and child-frame discovery
follows `Page.getFrameTree`, which lists local frames only.

#### Transient highlight and ref legend (OBS-06 draft)

`browser_act` also defines one ref-bound `highlight` action and a
`clear_highlights` action on an explicit tab. This is a small, transient mark,
not a page comment, a saved annotation or a new snapshot. The parent owns the
native Rust/CEF gate, the ref registry and the transport; the renderer owns
the closed-root box and its expiry.

```ts
// action: "highlight"
{ tab: string, ref: string }   // one ref from the latest successful snapshot

// action: "clear_highlights"
{ tab: string }

// highlight result
{
  status: "done",
  ref: string,
  label: string,               // the same snapshot row's redacted label
  expiresAt: number,
}

// clear result
{ status: "done", cleared: number }
```

The typed command takes no label, rectangle, colour, duration, script,
selector, path or options object. Its legend label is the already-redacted
label stored with that same ref when the snapshot was committed. It is never
agent-supplied text and is never read again from the page. A page-authored
attribute, id, class, selector or script is never a ref. The renderer does
not call `querySelector`, evaluate page code, read a label or value, or take
a new snapshot for a highlight.

The parent's existing `requestId`, tab, document, input count and epoch
envelope still applies. A ref is resolved only through the live registry for
the same tab, document and epoch; a stale, foreign, malformed, unverified or
cross-tab ref is refused before any paint. The target is rechecked at draw
time: attached, in the same document, visible, and outside an inert,
`aria-hidden`, closed-shadow or protected subtree. A password, file or hidden
input is refused, as is a control that has become private or hidden since the
snapshot. Failures use the existing `not_executed` and `reason` shape rather
than a painted partial result.

The live mark is one fixed, pointer-transparent box in an isolated closed
shadow root. It replaces any older typed mark before it is drawn. It never
writes the target's style, attributes, HTML or scroll position, never creates
a comment, and never focuses, scrolls, moves the OS pointer or activates
another tab. A page's own CSS cannot style inside the closed root; page
geometry is unchanged. While it is visible, resize, scroll and
`visibilitychange` recheck the target and the viewport, so a background tab
or a resized pane drops a mark that no longer fits. The page mutation
observer ignores the renderer's own host insertion and removal, so a capture
or action cannot mistake the transient overlay for a page change. It still
counts real page mutations.

The privacy walk does not accept a closed root by an attribute, element
name, id, selector, app-prefix or page exception. The isolated-world
renderer exposes only its actual closed ShadowRoot object through a fixed,
argument-free accessor. The app evaluates that fixed expression without
serializing it, resolves the object to its browser-owned
`backendNodeId` with one fixed `DOM.describeNode`, releases the handle, and
rechecks the same tab, load, address, input count, generation and deadline.
The walk may allow exactly that backend id and refuses every other closed
root, including one created by the page before or after the mark. A page
imitating `data-threadbear-highlight` therefore cannot make its root trusted.
If the object handle or backend id cannot be proved, the app fails closed;
the direct read/capture paths remove only the app's own mark before their
strict scan rather than relaxing it.

The defaults are fixed: one typed mark, a 2000 ms lifetime, a 120-character
legend label, a six-row legend cap and a 320 px legend width. The renderer
component also enforces an 80 to 5000 ms bound and a hard cap of six marks,
but the typed action always replaces. A new successful
snapshot, a document or epoch change, the duration timer, `clear_highlights`,
a handoff, or the person's own control remove the mark. The closed root is
removed with its last box; nothing is left in the page or saved with a
comment.

The legend drawn for the person uses only those same-snapshot ref labels.
Any legend composited into a capture image belongs to the parent's capture
path (W03); this operation does not add pixels to a screenshot.

The existing page-comment picker and this highlight both use isolated closed
roots. The highlight never captures pointer input, so it cannot conflict
with the picker's pointer handling or change the page's layout. The direct
path clears the mark before handoff; opening the annotator or picking a
target must use the same cleanup adapter before the picker mounts. Older
peers do not advertise `highlight` and the Runner returns `not_executed`
without dispatch.

`clear_highlights` is idempotent and does not need a ref. It does not affect
any page comment or saved draft.

`capture_full_page` reads the full document of a specified embedded tab as
a PNG. It has a separate deadline and image-dimension cap. Chromium takes
bounded document tiles without changing the visible tab or scrolling the
page. If the document, host layout, inputs, ownership, or tile seams change
before the image is complete, the operation returns no image. Protected
pages remain unavailable for capture.

`capture_pdf` is advertised by a desktop through `browserDirectOps`; the
current implementation is the signed macOS GPUI Browser. It prints the
current committed document of one embedded tab to a PDF as a conversation
artifact. It is a separate, typed operation, not the page's
`window.print`, an evaluated script, an external program or a
person's print dialog. It takes no paper size, margin, header, footer,
page-range or destination parameters, and no path from the caller. The
desktop uses CEF's `CefBrowserHost::PrintToPDF` with background graphics and
the page's CSS page size preferred, then checks the completed bytes before
offering anything. It is a persistent write: the caller asks for it with
`browser_act` and `save: true`, which asks outside Full access. Plain PDF
bytes are not a tool result.

The desktop stages the file at a fresh app-minted path in an owner-only
folder under its own Chromium data folder. It creates the staging file
exclusively, records its device and inode, and after the CEF callback reads
it without following a symlink. It requires a regular file owned by this
user with no group or other access, the same device and inode, at most
16 MiB, a `%PDF-` header, a final `%%EOF`, and at least one page. The
response carries only bounded bytes and facts:

```ts
pdf: {
  data: string;                 // base64, internal to Runner-side retention
  mimeType: "application/pdf";
  bytes: number;                // 1..16 MiB
  pages: number;                // at least 1
}
```

The CEF writer's own behaviour is part of the staging contract. Pinned CEF
calls Chromium's POSIX `base::WriteFile`, which uses `creat(path, 0666)`:
an existing regular file is truncated in place, keeping its inode and its
existing owner-only mode, while a symlink would be followed and a removed
name created with a new inode. The desktop therefore reopens the recorded
file for writing with `O_NOFOLLOW` immediately before dispatch, and checks
that same device and inode again after the callback. The staging folder is
`0700`, the file `0600`, its parent is the app's own runtime folder, and no
other root or caller path is accepted.

The Runner keeps `data` internal. It bounds the base64 to the 16 MiB payload
(about 22.4 MB, below the 64 MiB transport frame), decodes once with the
exact declared byte count, and requires the `%PDF-` header, final `%%EOF`,
and page count to agree before writing. With `save: true` it saves through
the same conversation-owned, path-free private artifact boundary as a
capture. Existing conversation media directories can be used if owned by
the Runner user and writable by that user alone. Saved files use mode
`0600`.

`{ status: "saved"; artifact: { id: string; mediaType:
"application/pdf"; bytes: number; pages: number } }`. A save refusal or an
unavailable artifact store returns `status: "not_saved"` with a reason and
no bytes. The tool result contains neither the base64 bytes nor a path,
whether saving succeeds or not. Unlike an image, a PDF has no unsaved reply:
`capture_pdf` is only a `browser_act` action with `save: true`, and the
Runner refuses it before dispatch otherwise.

The request shares the capture gates: a committed HTTP(S) document, the
tab's existing busy ownership, no protected or unknown closed-shadow
document, the same request deadline and cancellation token, and a fresh
document/input/layout/ownership check before dispatch and again after the
callback. A changed page, a closed tab, a user taking control, a protected
document or a failed callback produces no artifact. PDF printing has a
60-second request budget.

CEF has no API to cancel an ongoing `PrintToPDF`. Its callback is the only
completion signal. If the request deadline passes first, the reply is
`outcome_unknown` and the staging file stays owned by that print job until
the callback arrives; the late callback is checked and cleaned exactly
once, and is never turned into an artifact. The same applies to a closed
tab and a cancelled request. The desktop also sweeps app-named staging
folders older than a day before starting another PDF, skipping any folder a
live job in this app still owns, so bytes abandoned by a callback that never
arrives are removed after a later app run, never at the deadline.
The normal user print path and every other tab are unchanged.

An `open` on a desktop with `isolated_profile` may set `isolated: true`.
The new tab gets its own temporary Chromium context; it cannot reuse another
tab's cookies or site storage. Closing the tab drops its context. A request
that cannot create the temporary context fails before opening a page.

`native_pointer` sends left clicks or hover to the
specified embedded tab. It takes either a fresh element ref or top-frame
CSS viewport coordinates. It checks the page's input owner, hit target,
and view geometry before sending the event to Chromium. The OS pointer
and selected Browser tab stay where they are. A successful receipt means
Chromium accepted the dispatch. Inspect the page to learn its effect.
The macOS native host cannot deliver a wheel through this route. A wheel
request returns `not_executed`; use `scroll` or `scroll_container` for page
scrolling.

`insert_text` inserts bounded committed text into one fresh, same-tab,
same-document `input`, `textarea` or contenteditable ref. It takes only `ref`
and `text`. Text is limited to 4,000 Unicode scalar values; tabs and other
control characters are refused. Line breaks are allowed in a textarea or
contenteditable target and refused for a single-line input. The exact element
must already own page focus, and it must still be connected, visible, enabled,
editable, non-private and focused when the renderer applies the text. The
renderer resolves the ref once, dispatches one cancelable synthetic
`beforeinput`, rechecks those facts for that same node, then writes the node
and dispatches one synthetic `input`.
Both events have `isTrusted:false`; there is no `keydown`/`keyup`, no `change`,
no OS key and no `Input.insertText`/`dispatchKeyEvent`. The command never calls
`focus()` or changes AppKit or first-responder focus. If focus moved before the
write, it returns `not_executed` and no field receives the text. Enter, Tab,
Escape and every other key chord are not exposed: the pinned CEF and Chromium
have no exact-node keyboard route, so a key request fails before dispatch
(an old `native_keyboard` request no longer matches the typed schema).
This is not a native typing or undo transaction: it creates no undo entry, and
the page's existing undo state is left alone. Existing `fill` keeps its full
value-replacement, input/change behaviour and its own existing semantics.
Inspect the page to learn the field's final value.

The runner uses the OS socket holder on its owner loopback connection, the
installed GPUI bundle and the running process signature to establish the
recipient. It matches all four TCP endpoints and the single process identity
(including its start generation) on both sides of signature verification.
Process replacement, multiple recipients, or a nonmatching installed build
makes the feature unavailable. The phone, web, Swift, other runners and Box
do not register as a Browser command recipient.

### Page annotation drawings in drafts

The embedded Browser's note workflow keeps its cropped PNG in the draft as
before. The app may also keep a bounded, optional vector drawing in that
draft's private page-comment record. This is app-local draft state, not a
runner or agent field:

- `version` is `1`; `document` is the same cleaned URL the note already
  shows; `revision` is the picker's shape generation at confirmation.
- Shapes are the picker's fixed pen, highlight, arrow, rectangle, ellipse or
  text kinds, with finite CSS-viewport points and the picker's existing
  palette, widths and text sizes. A drawing is at most 512 shapes, 4,096
  points per stroke, 32,768 points overall and 512 KiB serialized; text is at
  most 2,000 characters.
- The record is `markup` on the app's private page-comment draft. Older drafts
  have no field and still read. An unknown, corrupt or out-of-bounds record
  reads as none; the comment and PNG still attach.
- It is attached only from the same `capture` whose before/after page stamps
  matched, and only while `document` matches the note. Reopening a draft,
  replacing a target or reloading a page never replays shapes, selectors or
  pending text into the live page.
- The vector record is not part of `pageComments`, `threads.send` or
  `threads.edit`, and is not sent to a runner or model. Those keep the
  existing readable text, display ranges and PNG image. Editing a sent
  message therefore keeps the picture but cannot restore individual strokes.

## Pull requests

A github.com PR link clicked in a reply or in Highlights opens as a dock
panel beside Highlights (panel id `threadbear.pr:<canonical url>`) rather
than in the browser. Un-moved PR panels follow their thread (closing on
switch and returning with the thread); dragging one to another group or a
window of its own keeps it open across threads. The runner reads it with
the gh CLI (`runner/src/github-pr.ts`), signed in as whoever `gh auth` is
on this Mac: `github.pr` runs `gh pr view`, `gh pr diff` and `gh repo view`
with `-R owner/repo` from the temp folder, never inside a checkout, so no
repo's git config or hooks run.

```ts
type PrView = {
  url, owner, repo: string; number: number; title, author: string;
  state: 'open' | 'draft' | 'merged' | 'closed';
  head, base: string; additions, deletions, changedFiles: number;
  body: string;            // markdown, as written
  createdAt: string; mergedAt?: string; closedAt?: string; mergedBy?: string;
  review: '' | 'approved' | 'changes' | 'required';
  mergeable: 'yes' | 'conflicts' | 'unknown';
  canMerge: boolean;       // gh's account has write access and it's open
  mergeMethods: ('rebase' | 'squash' | 'merge')[];   // what the repo allows
  checks: { name: string; state: 'passed' | 'failed' | 'running' | 'pending' | 'skipped'; url?: string; seconds?: number }[];  // failed first
  activity: { kind: 'comment' | 'review'; author, body, at: string; review?: 'approved' | 'changes' | 'commented' }[];  // oldest first
  files: { path: string; from?: string; additions, deletions: number; hunks: Hunk[]; binary?: boolean }[];
  filesError?: string;     // the diff couldn't be read
  filesCut?: number;       // lines left out past 20,000
  filesLater?: boolean;    // asked for with files: false
};
```

A big PR's diff is the slowest read (two seconds for 600 KB), so the app
asks `github.pr` with `files: false` and `github.prFiles` together, and
shows the PR while its files are on their way. A runner older than that
ignores `files` and answers `github.prFiles` with `-32601`, and the app
keeps the files the first answer brought.

`github.prStates` gives the coloured state of each PR link in a transcript,
one `gh pr list` per repo (its latest 300), kept a minute; `github.prAct`
forgets that repo's states so the icons catch up. None of these is in a
thread key's reads (rpc-gate.ts): a thread can't merge or comment through
the app's connection. Another runner's thread still opens its PRs through
this Mac's gh.

Highlights lists a thread's PRs (its `pr` highlights that aren't pinned) under
Pull requests, above Links, which no longer lists them. While that shows, the
app asks `github.prStatus` for them: one `gh api graphql` call for up to 40 PRs,
each answer kept 30 seconds (`PrStatus`: `title`, `state`, `ci`, `review`,
`mergeable`, `unresolved`, `updatedAt`). Each open PR row has an auto-fix wand
(`prWatch.set`, `prWatch.list`, kept in `pr-watch.json`). While any PR is
watched, the runner checks GitHub every minute and sends the thread a message
for new problems (conflict, failing CI, unresolved review threads, changes
requested, or new non-bot reviews/comments), asks whether to merge once
approved, and snoozes for a day while all watched PRs wait for review.

## Connectors

Mike's agents get MCP services from his Connectors gateway on Bruce
(~/dev/me/connectors) and from claude.ai's connectors on each login.
Either can need signing in again. The runner watches the gateway so the
app can show what's signed in, and turns a sign-in error in a thread into
an ask (below).

**Where the gateway is.** runner.json's `connectors.url` (any URL on it;
the base is used), else the `connectors` MCP server's `url` in the main
login's `~/.claude.json` (only that field is read). `connectors.url: ""`
or `connectors.enabled: false` turns it off, as does
`THREADBEAR_CONNECTORS_URL=off` (tests); `THREADBEAR_CONNECTORS_URL`
set to a URL wins over both. Its calls carry the gateway's token, so the
URL must be `https:`, or plain `http:` only to this machine (`localhost`,
`127.0.0.0/8`, `[::1]`), with no name or password in it
(`runner/src/secure-url.ts`). One that isn't is not used, and doesn't
fall back on the next place: the gateway stays off, `connectors.status`
says why (`error` with state `off`) and so does the log. Every request to
it (`/health` too) refuses redirects, so a 307 can't pass the call on.

**Status.** The runner asks the gateway's open `GET <base>/health` every
3 minutes, and when the app passes `refresh` to `connectors.status`
(the panel opening, or its refresh button). One ask at a time, 5
seconds at most. The app never calls the gateway itself.

```ts
type ConnectorsStatus = {
  // off: no gateway set up. checking: no answer yet. unreachable: the
  // last ask failed, and error says how in a few words.
  state: "ok" | "unreachable" | "off" | "checking"
  url?: string          // the gateway's base, https://host:port
  checkedAt?: string    // when the last ask finished
  error?: string
  version?: string      // the gateway's, from /health
  release?: string
  services: ConnectorService[]   // empty unless ok
}

type ConnectorService = {
  id: string            // "notion"
  title: string         // "Notion"; from the id when the gateway sends none
  // unknown: a state word the runner doesn't know (message says more).
  state: "connected" | "signed_out" | "connecting" | "error" | "disabled" | "unknown"
  message?: string
  connectUrl?: string   // where Mike signs it in; set on anything not connected or disabled
}
```

`/health` is read leniently: `upstreams` may be a map of id to state
word (the first gateway: `ready`, `needs_sign_in`, `idle`, `connecting`,
`error`, `disabled`) or a list of `{ id, title?, state, message?,
connectUrl? }`, and unknown fields are ignored. A service with no
`connectUrl` of its own gets `<base>/admin/connect/<id>`. A relative one
is made absolute against the base; anything but http(s) is dropped.

The app's Connectors panel lists the services with their state and a
Connect button (Reconnect for one in `error`) that opens `connectUrl` in
the browser. Its icon in the activity bar gets the accent dot while a
service is `signed_out` (only Mike can fix that), and a grey dot while the
gateway is unreachable or a service is connecting or in error (those
usually sort themselves out).

**Sign-in errors in a thread.** A sign-in problem comes from where a tool
result came from and whether the call failed, never from what the result
says: what a connector reads (an email, a Notion page) is anyone's words,
and an email saying "Gmail needs signing in again" made an ask until 5
Nov. So (`connectors.ts`, `signInSignal`):

- claude.ai's: a failed call to one of that server's own tools
  (`mcp__claude_ai_Gmail__*`) whose result starts with the CLI's auth
  error, `MCP server "claude.ai Gmail" needs you to sign in again`
  (optionally after `Error:`). The service is the name without
  `claude.ai`; the page is `https://claude.ai/settings/connectors`,
  signed in as the thread's login. A result that worked never counts.
- the gateway's: a call to a signed-out service's stub tool
  `mcp__connectors__<prefix>__sign_in`, or a failed call to any of a
  service's tools (`mcp__connectors__<prefix>__*`, not the gateway's own
  `connectors__*`). That only names candidates: the prefix, and the id in
  any `/admin/connect/<id>` link in the result (a prefix can differ from
  its id, `cf` for `cloudflare`). The runner then asks the gateway's
  `/health` afresh, and only a candidate it lists as `signed_out` is a
  problem, with `/health`'s title for it and its connect page. No gateway
  set up, or no answer from `/health`: no problem, and the agent's own
  reply is all Mike sees.

When the thread's agent calls `end_turn` and the turn so far has a
sign-in problem that no ask covers (an ask covers it when one of its
links is the page, or its action or why names the service), `end_turn`
is refused once that turn, with an error result that starts `Not ended
yet: this turn ran into`, names each service and its page, and asks for
an ask with that page as a link if the work needs it. Called again, it's
taken as it is. Nothing new reaches the app: the ask is an ordinary one.

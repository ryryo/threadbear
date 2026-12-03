# Runner protocol: Embedded Browser control

Part of the runner protocol. [docs/protocol.md](../protocol.md) has the rules for all of it and which file each section is in.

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
browser credentials; the only profile metadata is the narrow list for
[named Browser profiles](panels.md#named-browser-profiles).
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

## Page comments in a message

The desktop browser attaches a page comment as an inline reference in the
originating thread's unsent draft. A sent comment is ordinary readable
`text` and, when available, an entry in the existing `images` list. Neither
older clients nor the agent need to understand a special marker to read it.

The owner's `threads.send` and `threads.edit` may also carry `pageComments`.
The matching `user.message` retains this optional display information. Each
entry has `block`, `title`, `url`, `target`, and `comment` as pairs of
zero-based UTF-8 byte offsets, start inclusive and end exclusive, into the
exact `text` sent. `block` is the full fallback text for that comment. The
other pairs lie inside it, in order. `image`, when given, is a zero-based
index in `images`. The records are in text order and do not overlap.
Only the supported ranges and image index are projected, with no extra text,
paths or other fields. Invalid ranges, or versions that do not support the
display information, leave the original readable text and images in place.
Relay projects ranges only while it can preserve the text and the image
index. Thread-scoped RPC keys cannot set the field.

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

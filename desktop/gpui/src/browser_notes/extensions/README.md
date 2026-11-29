# Page annotation extensions (W09)

This folder holds the owned parts of the T3 Code/Orca annotation extension:
the picker's multi-target and drawing model, the GPUI text handoff, the
explicit note export, and the compatibility notes for the parent.

## Sources and licence

- T3 Code `c2fcbd79523e0731a6d0ed354c3ec1e36713bb88`:
  `apps/desktop/src/preview/{PickPreload,PickTarget,AnnotationKeyboard}.ts`,
  `apps/web/src/components/preview/PreviewView.tsx` and
  `apps/web/src/lib/previewAnnotation.ts`. MIT; the notice is
  `docs/third-party/t3-code-MIT.txt`.
- Orca `1d0435cbba5ac4665fe71b2db2e3486fb2920005`, under
  `src/renderer/src/components/browser-pane/`: `annotate/drawing/markup-{drawing-model,gesture,shape-hit-test,shape-render}.ts`,
  `annotate/palette/*`, `annotate/capture/markup-screenshot-compose.ts`,
  `annotate/delivery/*`, `annotate/grab/*`; and
  `src/main/browser/element-grab/*`. MIT; the notice is `ORCA-MIT.txt` here.
- The picker and the extension model carry the attribution beside the
  adapted code.

No agent-browser shared code, no new dependency, no network call and no
Convex/Runner change was added.

## Regression repair

The signed Mac run `17c1cc6d1` failed first-link and region picks because the
in-page `chrome` strip began at `y=10` with `pointer-events:auto` and wrapped
over top-of-page content, competing with the picker layer. That strip is
gone. The inspected page now has only the existing full-page selection layer;
the tool, colour, size, Undo, Redo and Cancel controls live in the GPUI note toolbar
above the page. Their one-row height matches the prior two-button row, so
starting a pick or changing a target does not resize the page. Tool ids are
allowlisted enum ids, and the W09 first-link step clicks the link's DOM centre
and checks both `Element: <a>` and `keyboard === "app"`.

## What is wired today

ANN-02's drawing model is complete here: pen/line, highlight, arrow, box,
oval, text and eraser, whole-list drawing Undo/Redo, and the optional
validated draft record below. Draft Undo remains the composer's own.

`picker.js` keeps the existing T3 picker contract for `live.rs`:
`next()` publishes `target`, `anchor`, `selectionVersion` and the existing
error flags; `stamp()`/`prepare()` still return one viewport rectangle, so the
existing crop is preserved. The union of every target is that rectangle.
The picker adds, in the same closed shadow root:

- Grab stays the existing single-target pick and note-card confirmation; the
  extensions do not add a second review sheet. Select (V) click and
  Shift-click multi-select. Group (M) is an additive marquee that selects
  leaf elements/links/buttons, or falls back to a region. Area (R) still
  draws a region only, as the existing GPUI switch expects.
- A source-backed drawing model: pen (D), highlight (H), arrow (A), box (B),
  oval (O), text (T) and eraser (E), with whole-list Undo/Redo
  (Ctrl/Cmd+Z, Ctrl/Cmd+Shift+Z, Ctrl+Y) and Orca's swept eraser hit test.
  The eraser removes ink only; it never removes an element target or a
  grouped region. A cancelled pointer or palm rejection restores the ink it
  had started to erase.
- The existing GPUI note toolbar above the page now carries the current
  tool, colour, width or text size, Undo, Redo and Cancel as small
  PushButtons. They cycle through fixed, allowlisted choices and dispatch
  enum ids into the isolated world. The inspected page gains no control
  strip and no pointer-catching overlay above its content; only the existing
  full-page selection layer, outlines, ink and a non-interactive pending-text
  marker remain. The GPUI card keeps its viewport-based
  `compact_width`/`compact_origin` placement and its rows wrap.

The existing capture, pointer blocking, hit testing, hover/selection
outlines, region clipping, private staging, `media.import`, chip insertion,
draft Undo, drop/reopen, draft save and history paths are untouched. Draft
Undo belongs to the GPUI composer; the drawing Undo/Redo buttons and page
shortcuts call only the picker. `PageNote` grew one optional field, described
below, and its offset/chip/image serialization is otherwise unchanged.

## Page text stays in GPUI

The Text tool does not open an input in the page. Clicking a text spot
reserves `{id, x, y}` only. `live.rs` validates the id and coordinates, then
the GPUI note card focuses its own text field. Typing and paste stay in GPUI.
The unsubmitted text is not in the page DOM, `browser_note_dump`, the page's
keyboard stream, or any `data-*` attribute.

`Add text` sends the confirmed value through `LivePicker::add_text`, which
evaluates `threadbearPicker.addText` inside the picker's isolated world. The
first argument is JSON-escaped, the picker verifies the request id and that
the point is within one pixel of the reservation, and only then renders the
text shape. `Cancel text`, Escape on the text field, a tool/page change, or
the note card closing sends or performs the explicit cancel. The page
receives only confirmed drawing operations.

## Selection and commit validation

`live.rs` now reads `tool`, `shapeCount`, `shapeRevision`, `canUndo`,
`canRedo` and `textRequest` from the picker's selection value. At capture the
picker also returns its validated `shapes` in `prepare()` and `stamp(true)`.
`browser_notes.rs` stores the counters on `Pick`; `browser_note_dump` reports
`tool`, `drawings` and `textPending` for automation, never the text.
No page-visible `data-threadbear-annotation-*` attributes remain.

At the one confirm boundary the note checks the existing thread/tab/document
identity (`Pick::valid`), rejects a waiting text reservation, and calls
`LivePicker::capture(version, shape_count, shape_revision, tool)`. `capture`
rejects a different selection version, tool, committed shape count, shape
collection revision, or any waiting text reservation, both before and after
the screenshot. A changed page therefore
cannot be cropped as if it were the selected one, and stale drawings cannot
be attached silently.

## Compatibility contract

`target` is still a short token from the picker. A single element keeps its
`localName` and therefore `Element: <tag>`. A single region keeps `region`
and therefore `Selected region`. New tokens are mapped only at the method
boundary in `browser_notes.rs`:

| picker token | note target |
| --- | --- |
| `drawing` | `Drawing` |
| `multi` | `Multiple targets` |
| a `localName` | `Element: <tag>` (unchanged) |
| `region` | `Selected region` (unchanged) |

Old drafts and history still deserialize because `PageNote.markup` is optional.
The picker publishes `elements`, `regions` and `shapes`; only `shapes` is read,
and only by `prepare()` / `stamp(true)` at confirmation. Element selectors and
region ids are not persisted; a text shape carries only the page text the
person confirmed, never the draft comment, form values or page HTML.

## Persisted markup

The cropped PNG remains the ordinary attachment and the only agent-facing
picture. A confirmed draft also keeps the bounded vector model in an optional,
additive `PageNote.markup`:

```json
{
  "markup": {
    "version": 1,
    "document": "https://example.test/a",
    "revision": 4,
    "shapes": ["<the picker's shape objects>"]
  }
}
```

`document` is the same cleaned URL the note already stores, and `revision` is
the picker's shape generation at confirmation. The field is
`#[serde(default, skip_serializing_if = "Option::is_none", deserialize_with =
"deserialize_markup")]`: an older draft has none, an unknown or invalid one
reads as `None`, and the note, comment and PNG still load.

Validation is fail-closed (`extensions/model.rs`): version 1 only; a non-empty
document of at most 2,048 characters; at most 512 shapes, 4,096 points per
stroke and 32,768 points overall; finite coordinates within 1,000,000 CSS px;
only the picker's fixed palette, widths and text sizes; text of at most 2,000
characters; and at most 512 KiB of serialized shapes. An invalid model is
dropped; the PNG fallback is unchanged.

The model is attached only from the same `capture` that produced the image,
after its before/after stamps matched, so a changed page, target replacement
or a shape kind this build cannot read leaves the vector model out while the
existing note and PNG path continue. It is never sent to a runner, model or
page, and no live picker is given a restore call: reopening a draft or
replacing a target can never revive selectors, pending text or unsaved ink.
A note whose URL differs from `document` keeps its words and PNG but reports
no saved drawing. Editing a sent message also has no vector model, because
`PageCommentRef` carries display ranges only; that is a deliberate provider
payload limit, not a fallback read of the draft file.

## Explicit copy

The page has no clipboard call and no Copy button. The only explicit export
is the GPUI **Copy details** button. It writes through the app's clipboard
after the user's click, validates the pick against its thread/tab/document
first, and exports only the note's URL, title, target, comment and picture
state through `AnnotationExport::to_text`. It does not read page HTML, infer
a shape from page input, or ask the inspected site for clipboard permission.
No automated test writes the real Mac clipboard.

## Conditional ANN-03 / ANN-04

Both were investigated against the pinned primary sources and **not
implemented**, because the Threadbear prerequisites are absent. This is an
investigation result, not a missing call site waiting to be wired.

### ANN-03, bounded style interaction

T3 Code's source is `apps/desktop/src/preview/PickPreload.ts` at
`c2fcbd79523e0731a6d0ed354c3ec1e36713bb88`:

- `styleChanges` and per-target `baselineStyles` at lines 896 and 1014-1030.
- `setStyleForSelected(property, value)` writes inline element styles and
  records `previousValue`; `restoreStyles()` at lines 1665-1676 restores
  those baselines on teardown.
- Submitted changes are snapshotted at lines 1779-1808 and joined to an
  element `selector` captured later.

Threadbear has no equivalent. The only same-page controls are the existing
tool/colour/width/font toolbar in
`SidePane::render_browser_note_toolbar` (`desktop/gpui/src/browser_notes.rs`)
which calls `LivePicker::set_tool` / `set_color` / `set_width` /
`set_font_size` (`desktop/gpui/src/browser_notes/live.rs`), and the picker's
`setTool` / `setColor` / `setWidth` / `setFontSize`
(`desktop/gpui/src/browser_notes/picker.js`). Those change the next stroke,
not a selected element. `Selection` and `Stamp` carry no target id, baseline
or style-change field; `Pick` has no style state; `browser_note_dump` exposes
no element id. T3's interaction also needs a changed-style rollback baseline
that survives frontend/user writes. Adding it would be a new styled-element
interaction, not an existing reversible UI, so no stylesheet or JS surface
was added. If it is ever taken up, the smallest honest seam is opaque target
ids plus a `property -> {previousValue, writtenValue, generation}` map in the
isolated picker, restoring only while the current value is still the one we
wrote.

### ANN-04, dictation

T3 Code's voice path is not a private input widget inside the annotation
picker. `apps/web/src/components/preview/PreviewView.tsx` at the same commit
mints a per-pick `sessionId: randomUUID()` and the app's dictation shortcuts
at lines 832-838, then passes that config to `bridge.pickElement`.
`PickPreload.ts` lines 649-739 render voice state and send
`ANNOTATION_VOICE_EVENT_CHANNEL` events; its comment says recording happens
in the application renderer, which owns microphone consent. Lines 770-850
mirror state back.

Threadbear has no in-app dictation, microphone capture, audio client or
per-thread/session voice path in `desktop/gpui` or `desktop/core`; the
composer relies on the system's own dictation. Building T3's path would need
OS permission prompts, a separate audio client and raw speech handling, all
outside this assignment. It is therefore investigation only.

Orca's pinned `annotate/` sources add nothing here: their palette style
controls (`palette/MarkupPaletteTools.tsx`, `markup-tools/MarkupToolbar.tsx`)
choose colour, width and text size for the next stroke, not a live element
style, and the folder has no voice or audio path.

## Evidence and limits

Tested locally in this worktree:

- `node --check desktop/gpui/src/browser_notes/picker.js` (syntax).
- `rustfmt --edition 2021` on the owned Rust files (parse/format).
- `model.rs` and `geometry.rs` compiled with `rustc --test` against the
  workspace's compiled `serde`/`serde_json` rlibs and a stub `tr!` crate; all
  11 tests pass. This is an isolated model/geometry check, not the app.
- This pass did not compile the app or run Cargo tests (the assignment
  forbids a Cargo build). The new regressions are in the Rust test modules:
  markup round-trip/document/revision, palette/bounds/unknown-kind rejection,
  live-selection tolerance, old-note loading, image fallback, and the fact
  that a saved drawing is absent from `PageCommentRef`.
- Step text was checked against the other step files for collisions.

Not run here, and therefore not claimed:

- No GPUI/Rust build of the app or CEF test was run.
- No live CEF, real pointer, real IME or real Runner run was made.
- New feature scenarios are tagged `@gpui-pending`; they are real-app
  definitions, not passing results. The six pre-existing live cases are
  unchanged.
- The Rust text bounds are an estimate; the picker owns the exact measured
  text box used for drawing and cropping.
- A sent message's page comment cannot restore vector shapes, because the
  provider-visible `pageComments` payload carries display ranges only. The
  PNG remains the agent-facing picture.

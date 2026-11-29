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
- Orca `1d0435cbba5ac4665fe71b2db2e3486fb2920005`:
  `annotate/drawing/markup-{drawing-model,gesture,shape-hit-test,shape-render}.ts`,
  `annotate/palette/*`, `annotate/capture/markup-screenshot-compose.ts`,
  `annotate/delivery/*`, `annotate/grab/*`, and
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
the tool, colour, size, Undo and Cancel controls live in the GPUI note toolbar
above the page. Their one-row height matches the prior two-button row, so
starting a pick or changing a target does not resize the page. Tool ids are
allowlisted enum ids, and the W09 first-link step clicks the link's DOM centre
and checks both `Element: <a>` and `keyboard === "app"`.

## What is wired today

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
- The existing GPUI note toolbar above the page now carries the current
  tool, colour, width or text size, Undo and Cancel as small PushButtons.
  They cycle through fixed, allowlisted choices and dispatch enum ids into
  the isolated world. The inspected page gains no control strip and no
  pointer-catching overlay above its content; only the existing full-page
  selection layer, outlines, ink and a non-interactive pending-text marker
  remain. The GPUI card keeps its viewport-based
  `compact_width`/`compact_origin` placement and its rows wrap.

The existing capture, pointer blocking, hit testing, hover/selection
outlines, region clipping, private staging, `media.import`, chip insertion,
Undo, drop/reopen, draft save and history paths are untouched. `PageNote`
and its offset/chip/image serialization are unchanged.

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

`live.rs` now reads `tool`, `shapeCount`, `shapeRevision` and `textRequest`
from the picker's selection value. `browser_notes.rs` stores them on `Pick`; `browser_note_dump`
reports `tool`, `drawings` and `textPending` for automation, never the text.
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

Old drafts and history still deserialize because `PageNote` did not grow.
The picker also publishes `elements`, `regions` and `shapes`; `live.rs` still
does not consume those arrays. That is a separate parent decision.

## Persisted markup seam

The drawing is persisted only as the cropped note image, through the existing
`PageNote.image` field. Vector shapes are not persisted in drafts or history,
so reopening a draft cannot re-edit individual strokes. This is deliberate
for W09 because `PageNote` and the draft/history serializers are compatibility
contracts owned by the parent.

If vector markup must survive drafts, the precise seam is an optional,
additive field on `PageNote`:

```json
{
  "markup": {
    "version": 1,
    "shapes": ["<the picker's shape objects>"],
    "regions": ["<id and rect>"],
    "elements": ["<tag, label and rect>"]
  }
}
```

It must be `#[serde(default, skip_serializing_if = "Option::is_none")]`, so
old drafts read as `None` and older readers ignore the unknown field. The
parent must decide the size limit, whether the sent-message projection keeps
it, and whether the image stays the only agent-facing representation. This
change is not made here.

## Explicit copy

The page has no clipboard call and no Copy button. The only explicit export
is the GPUI **Copy details** button. It writes through the app's clipboard
after the user's click, validates the pick against its thread/tab/document
first, and exports only the note's URL, title, target, comment and picture
state through `AnnotationExport::to_text`. It does not read page HTML, infer
a shape from page input, or ask the inspected site for clipboard permission.
No automated test writes the real Mac clipboard.

## Conditional behaviour

ANN-03 live CSS preview and ANN-04 dictation are **not implemented**. The
picker has no style-change payload, no microphone path and no automatic text
delivery. No raw page eval is exposed to the agent.

## Evidence and limits

Tested locally in this worktree:

- `node --check desktop/gpui/src/browser_notes/picker.js` (syntax).
- `rustfmt --edition 2021` on the owned Rust files (parse/format).
- The extension model was compiled in an isolated temporary crate with the
  workspace's pinned `serde 1.0.229` / `serde_json 1.0.154`; its 5 tests pass
  (target mapping, export text, picker JSON round-trip, stroke/highlight
  bounds, tool ids/cycles).
- Step text was checked against the other step files for collisions, and the
  new steps file parses with the available esbuild TypeScript loader.

Not run here, and therefore not claimed:

- No GPUI/Rust build of the app or CEF test was run (no heavy build in this
  assignment). The isolated model test is not an app build.
- No live CEF, real pointer, real IME or real Runner run was made.
- The feature file is tagged `@gpui-pending` for that reason; it is a
  real-app definition, not a passing result. Its tool changes click the GPUI
  toolbar, and its first-link step selects the link's DOM centre and checks
  both the target and `keyboard === "app"`.
- The Rust text bounds are an estimate; the picker owns the exact measured
  text box used for drawing and cropping.

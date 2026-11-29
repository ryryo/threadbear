// Structural observations and wait conditions for the direct embedded Browser.
//
// Adapted from T3 Code's ServerBrowserPage.ts at
// 46c0db9b2753a4b3501c039be16ff0bac8d86000 (waits, accessible roles and
// masked-value handling) and from the existing Threadbear control.js walker
// (visibility, protected fields and the fail-closed hidden/shadow filters).
// Copyright (c) 2026 T3 Tools Inc. (MIT; see T3-LICENSE). The retained walker
// policy comes from control.js, whose native input helpers also carry Orca's
// MIT attribution (Copyright (c) 2026 Lovecast Inc.; see ORCA-LICENSE).
//
// This file is a lexical module, not an IIFE and not a global. The parent
// concatenates it with control.js inside one wrapper, then calls
//
//   const observe = makeDirectObservation({
//     visible, actionable, privateField, redact, field,
//   });
//
// from the existing isolated-world scope. It owns no refs or snapshots and
// installs no global. Highlight overlays are bounded, tracked per factory and
// removed by their timer or clearHighlights(). `visible`, `actionable`,
// `privateField`, `redact` and `field` are the exact helpers already used by
// control.js; this module never reimplements or broadens their policy.
//
// Callable contract:
//   observe.describe(node, secrets)
//     -> { role, enabled, checked?, selected?, expanded? }
//     Returns { role: "none", enabled: false } for a node that is not an
//     element, is not visible, is a protected field, or is inside an inert or
//     aria-hidden subtree. It never returns a label, value, id, class or any
//     other page-authored string. A page-authored `role` is accepted only when
//     one of its tokens is a known ARIA role; otherwise the native role is used,
//     so a password can never be echoed through the role field.
//     `enabled` is false for disabled/aria-disabled controls and whenever the
//     supplied `actionable` helper says the node cannot be acted on.
//     `checked` is emitted only for checkbox/radio/switch/menuitemcheckbox/
//     menuitemradio; an aria-checked="mixed" value is omitted because the
//     contract is boolean. `selected` is emitted for option/row/tab/gridcell/
//     treeitem/columnheader/rowheader. `expanded` is emitted whenever
//     aria-expanded is true/false, and for an open/closed <details>.
//
//   observe.matchesWait(request, sanitizedSnapshot)
//     -> boolean. `request.condition` (or `kind`/`type`) is one of "ready",
//     "text", "url" or "element". An optional query is request.query, or the
//     condition-specific aliases documented below. This function is pure
//     except for "ready", which reads document.readyState in the current
//     isolated world, exactly as T3 Code's snapshot does. It never reads the
//     DOM for text/url/element, never runs a selector or JavaScript, never
//     calls redact, and never touches the secret list. It only compares the
//     bounded, already-redacted values the parent put in sanitizedSnapshot.
//     A malformed request, unknown condition, missing query or missing snapshot
//     returns false. It never throws.
//
//   observe.label(node, secrets) -> string
//     The existing snapshot label expression, with the same visibility and
//     protected-field gates and the same 120-character redacted bound. This is
//     a drop-in replacement for the label redaction in control.js's walker.
//     It returns "" for an invisible or protected node and never reads a
//     value/defaultValue.
//
//   observe.snapshotNodePolicy(node, { computedStyle? })
//     -> "accept" | "skip" | "reject", for the existing TreeWalker acceptNode.
//     It preserves control.js's exact filter: text nodes accept; script/style/
//     select/iframe/frame/object/embed/contenteditable/inert/aria-hidden,
//     protected fields and invisible elements reject; a display:contents node
//     outside aria-hidden/inert skips so its visible children can be visited.
//     The caller still owns the node budget, the text budget, ref creation and
//     ref lifetime. Hidden or protected nodes are never traversed by this
//     helper. It performs no layout mutation and does not call focus, scroll or
//     elementFromPoint.
//
//   observe.tree(root, options) -> { status, tree, flat, lines, delta?, ... }
//     The typed hierarchical half of OBS-01. Options: depth (0..12, default 4),
//     scopeRef (an existing registry ref) or scope (an admitted node), refs (the
//     parent's exact ref Map), refFor (optional alias lookup), secrets, shadow
//     ("none" or explicit "open"), interactive, includeText, delta/previous,
//     maxNodes/maxChildren/maxName, and identity/current. It returns bounded
//     nested nodes and a preorder flat form. A ref is emitted only when it
//     still names that exact node in the registry; this module never mints or
//     renumbers one. No frame or closed shadow root is traversed.
//
//   observe.flatten(tree) / observe.deltaLines(previous, current)
//     Bounded, line-oriented helpers for the parent's delta projection. They
//     never mutate the previous tree or lines.
//
//   observe.locate(request, context) -> { status, node?, ref?, depth? }
//     OBS-05. request.ref is resolved only through context.refs (the exact node
//     registry); no selector is evaluated. request.scopeRef narrows and
//     request.depth bounds the ancestry distance. A semantic role/name query
//     returns status "ambiguous" with a count instead of choosing the first.
//     context.identity/current and detached/cross-document/closed-shadow/open
//     shadow admission are checked before returning a node.
//
//   observe.get(node, request, secrets) -> { status, what, value }
//   observe.is(node, request, secrets)  -> { status, what, matched }
//     OBS-02/OBS-03. Only allowlisted state is read: role, bounded redacted
//     name/text/value, tag/type, box, named non-secret attributes, and booleans
//     such as enabled, checked, selected, expanded, editable, focused and
//     inViewport. Raw HTML, arbitrary attributes, protected fields and page
//     expressions are refused. Request may be a string or {what, document?,
//     openShadow?, attribute?}.
//
//   observe.highlight(node, options) -> { status, id?, phase, reused? }
//   observe.clearHighlights()
//     OBS-06. One fixed, pointer-transparent overlay is appended to the page's
//     existing layer; the target's style, scroll, comments and HTML are never
//     written. phase is "show" (default) or "hide"; durationMs is 80..5000,
//     throttleMs 0..5000 and color is accent/danger/success. Invalid options
//     leave every existing overlay untouched. At most six overlays are tracked;
//     clearHighlights removes them all.
//
//   observe.commitSnapshot(previous, candidate)
//     OBS-01 lifecycle. A non-done or partial candidate returns the previous
//     valid snapshot unchanged. The parent swaps refs only after this commits,
//     so a failed read never deletes the last usable snapshot.
//
//   observe.capabilities
//     Frozen, explicit claims: openShadow is allowed only when requested;
//     closed shadow, detached targets, cross-origin frames, raw HTML and
//     arbitrary selectors are never claimed.
//
//   observe.sameFrameIdentity(left, right) / observe.frameRequestMatches(request, response)
//     Strict six-field identity checks for the OBS-04 CEF handoff below.
//
// Sanitized snapshot shape (all fields optional; extra fields are ignored):
//   {
//     url: string,                    // bounded, redacted page URL
//     text: string,                   // bounded, redacted visible text
//     visibleText: string,            // alias for text
//     elements: [{
//       role, label, name, enabled, checked, selected, expanded
//     }]
//   }
// `observations`, `rows` and `items` are accepted as aliases for `elements`.
// Element labels/names are bounded and redacted by the parent before they are
// passed here. String element entries are compared as labels. An element query
// may be a plain string (case-insensitive substring of role, label or
// "role label"), or an object whose role/name/label/text/enabled/checked/
// selected/expanded fields must all match. Nothing in a query is ever parsed as
// CSS or evaluated.
//
// Frame and closed-root handoff (deliberately not provided here): T3 Code's
// openReaders() creates one isolated world per frame, reads the DOTTED_SCRIPT
// in each, and rejects a changed frame list; this module only observes a node
// or a snapshot that is already scoped to one document. The parent must keep
// refs, frame identity and document identity outside this module, supply a
// subframe's own sanitized snapshot rather than top-level text/url, and invoke
// "ready" in that frame's isolated world. Open shadow roots are not walked
// here: control.js's inspectPrivate() and the Rust known_document() check remain
// the fail-closed owners for open/closed shadow roots. Do not expose frame or
// closed-root inspection as supported until that isolated-context work and its
// identity checks land.
//
// Highlight/inspect handoff: call describe()/label() only for nodes the snapshot
// walker accepted. A "none" observation means the node is hidden or protected
// and must not be highlighted, scrolled to or inspected. Describe never calls
// getClientRects, focus, scrollIntoView or elementFromPoint itself.

function makeDirectObservation(dependencies) {
  const source = dependencies && typeof dependencies === 'object' ? dependencies : {};
  const visible = typeof source.visible === 'function' ? source.visible : () => true;
  const actionable = typeof source.actionable === 'function' ? source.actionable : () => true;
  const privateField = typeof source.privateField === 'function' ? source.privateField : () => false;
  const redact = typeof source.redact === 'function' ? source.redact : (value, _secrets, limit) =>
    typeof value === 'string' ? value.slice(0, limit) : '';
  const field = typeof source.field === 'function' ? source.field : () => false;
  const setTimer = typeof source.setTimeout === 'function' ? source.setTimeout
    : typeof setTimeout === 'function' ? setTimeout : null;
  const clearTimer = typeof source.clearTimeout === 'function' ? source.clearTimeout
    : typeof clearTimeout === 'function' ? clearTimeout : null;
  const now = typeof source.now === 'function' ? source.now : () => Date.now();

  const MAX_LABEL = 120;
  const MAX_WAIT_TEXT = 20_000;
  const MAX_WAIT_URL = 8_192;
  const MAX_WAIT_QUERY = 2_000;
  const MAX_ELEMENT_QUERY = 200;
  const MAX_ELEMENTS = 120;
  const MAX_TREE_DEPTH = 12;
  const MAX_TREE_NODES = 400;
  const MAX_TREE_CHILDREN = 80;
  const MAX_TREE_NAME = 120;
  const MAX_HIGHLIGHTS = 6;
  const MAX_HIGHLIGHT_MS = 5_000;
  const MIN_HIGHLIGHT_MS = 80;
  const MAX_THROTTLE_MS = 5_000;

  const HIDDEN_TREE = 'script, style, select, iframe, frame, object, embed, [contenteditable], [inert], [aria-hidden="true"]';
  const HIDDEN_ANCESTORS = '[inert], [aria-hidden="true"]';
  const DISPLAY_CONTENTS_PARENTS = '[aria-hidden="true"], [inert]';
  // Containers the snapshot walker rejects, so no direct observation may claim
  // their contents were inspected.
  const OUTSIDE_SURFACE = new Set([
    'iframe', 'frame', 'object', 'embed', 'script', 'style', 'template', 'noscript',
    'head', 'meta', 'link', 'title', 'br',
  ]);

  // WAI-ARIA 1.2 roles. Unknown author strings are never returned, so a page
  // cannot echo a protected value through role="<value>".
  const ROLES = new Set([
    'alert', 'alertdialog', 'application', 'article', 'banner', 'blockquote', 'button',
    'caption', 'cell', 'checkbox', 'code', 'columnheader', 'combobox', 'complementary',
    'contentinfo', 'definition', 'deletion', 'dialog', 'directory', 'document', 'emphasis',
    'feed', 'figure', 'form', 'generic', 'grid', 'gridcell', 'group', 'heading', 'img',
    'insertion', 'link', 'list', 'listbox', 'listitem', 'log', 'main', 'mark', 'marquee',
    'math', 'menu', 'menubar', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'meter',
    'navigation', 'none', 'note', 'option', 'paragraph', 'presentation', 'progressbar',
    'radio', 'radiogroup', 'region', 'row', 'rowgroup', 'rowheader', 'scrollbar', 'search',
    'searchbox', 'separator', 'slider', 'spinbutton', 'status', 'strong', 'subscript',
    'suggestion', 'superscript', 'switch', 'tab', 'table', 'tablist', 'tabpanel', 'term',
    'textbox', 'time', 'timer', 'toolbar', 'tooltip', 'tree', 'treegrid', 'treeitem',
  ]);

  const CHECKABLE = new Set([
    'checkbox', 'radio', 'switch', 'menuitemcheckbox', 'menuitemradio',
  ]);
  const SELECTABLE = new Set([
    'option', 'row', 'tab', 'gridcell', 'treeitem', 'columnheader', 'rowheader',
  ]);

  function none() {
    return { role: 'none', enabled: false };
  }

  function attr(node, name) {
    try {
      const value = node && typeof node.getAttribute === 'function' ? node.getAttribute(name) : null;
      return typeof value === 'string' ? value : null;
    } catch {
      return null;
    }
  }

  function has(node, name) {
    try {
      return Boolean(node && typeof node.hasAttribute === 'function' && node.hasAttribute(name));
    } catch {
      return false;
    }
  }

  function prop(node, name) {
    try {
      return node ? node[name] : undefined;
    } catch {
      return undefined;
    }
  }

  function localName(node) {
    const name = prop(node, 'localName');
    return typeof name === 'string' ? name.slice(0, 64).toLowerCase() : '';
  }

  function isElement(node) {
    if (!node || typeof node !== 'object') return false;
    const type = prop(node, 'nodeType');
    if (type !== undefined) return type === 1;
    return typeof prop(node, 'localName') === 'string';
  }

  function boolAttribute(node, name) {
    const value = attr(node, name);
    if (value === null) return undefined;
    const token = value.slice(0, 16).trim().toLowerCase();
    if (token === 'true') return true;
    if (token === 'false') return false;
    return undefined;
  }

  function insideHiddenTree(node) {
    try {
      return Boolean(node && typeof node.closest === 'function' && node.closest(HIDDEN_ANCESTORS));
    } catch {
      return false;
    }
  }

  function inputType(node) {
    return (attr(node, 'type') ?? (typeof prop(node, 'type') === 'string' ? prop(node, 'type') : 'text'))
      .slice(0, 32).toLowerCase();
  }

  function intrinsicallyPrivate(node) {
    return localName(node) === 'input' && ['hidden', 'password', 'file'].includes(inputType(node));
  }

  function nativeRole(node, name) {
    if (name === 'a' || name === 'area') return has(node, 'href') ? 'link' : 'generic';
    if (name === 'button') return 'button';
    if (name === 'input') {
      const type = inputType(node);
      if (type === 'hidden' || type === 'password' || type === 'file') return 'none';
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      if (type === 'range') return 'slider';
      if (type === 'number') return 'spinbutton';
      if (type === 'search') return 'searchbox';
      if (type === 'button' || type === 'submit' || type === 'reset' || type === 'image' ||
          type === 'color') return 'button';
      if (type === 'date' || type === 'datetime-local' || type === 'month' || type === 'time' ||
          type === 'week') return 'textbox';
      return 'textbox';
    }
    if (name === 'textarea') return 'textbox';
    if (name === 'select') {
      const size = Number.parseInt(attr(node, 'size') ?? '', 10);
      return has(node, 'multiple') || (Number.isFinite(size) && size > 1) ? 'listbox' : 'combobox';
    }
    if (name === 'option') return 'option';
    if (name === 'optgroup') return 'group';
    if (name === 'h1' || name === 'h2' || name === 'h3' || name === 'h4' || name === 'h5' ||
        name === 'h6') return 'heading';
    if (name === 'img') return 'img';
    if (name === 'svg' || name === 'canvas') return 'img';
    if (name === 'table') return 'table';
    if (name === 'caption') return 'caption';
    if (name === 'thead' || name === 'tbody' || name === 'tfoot') return 'rowgroup';
    if (name === 'tr') return 'row';
    if (name === 'td') return 'cell';
    if (name === 'th') return attr(node, 'scope') === 'row' ? 'rowheader' : 'columnheader';
    if (name === 'ul' || name === 'ol' || name === 'menu' || name === 'dl') return 'list';
    if (name === 'li' || name === 'dt' || name === 'dd') return name === 'li' ? 'listitem' : name === 'dt' ? 'term' : 'definition';
    if (name === 'p') return 'paragraph';
    if (name === 'blockquote') return 'blockquote';
    if (name === 'code') return 'code';
    if (name === 'hr') return 'separator';
    if (name === 'nav') return 'navigation';
    if (name === 'main') return 'main';
    if (name === 'header') return 'banner';
    if (name === 'footer') return 'contentinfo';
    if (name === 'aside') return 'complementary';
    if (name === 'section') return 'region';
    if (name === 'article') return 'article';
    if (name === 'form') return 'form';
    if (name === 'dialog') return 'dialog';
    if (name === 'details') return 'group';
    if (name === 'summary') return 'button';
    if (name === 'fieldset') return 'group';
    if (name === 'legend' || name === 'label') return 'generic';
    if (name === 'progress') return 'progressbar';
    if (name === 'meter') return 'meter';
    if (name === 'output') return 'status';
    if (name === 'time') return 'time';
    if (name === 'html' || name === 'body') return 'document';
    if (name === 'search') return 'search';
    if (name === 'math') return 'math';
    // Frames, embedded objects and script/style/template content are outside the
    // user-visible surface this snapshot may claim to have inspected.
    if (name === 'iframe' || name === 'frame' || name === 'object' || name === 'embed' ||
        name === 'script' || name === 'style' || name === 'template' || name === 'noscript' ||
        name === 'head' || name === 'meta' || name === 'link' || name === 'title' ||
        name === 'br') return 'none';
    return 'generic';
  }

  function roleOf(node, name) {
    const authored = attr(node, 'role');
    if (authored !== null) {
      for (const token of authored.slice(0, 256).trim().toLowerCase().split(/\s+/)) {
        if (ROLES.has(token)) return token;
      }
    }
    return nativeRole(node, name);
  }

  function enabledOf(node) {
    if (boolAttribute(node, 'aria-disabled') === true) return false;
    if (prop(node, 'disabled') === true) return false;
    try {
      if (typeof node.matches === 'function' && node.matches(':disabled')) return false;
    } catch {
      return false;
    }
    try {
      return actionable(node) === true;
    } catch {
      return false;
    }
  }

  function ariaBoolean(node, name) {
    // An invalid or "mixed" value is present but not representable as a
    // boolean, so it must not fall through to a native property.
    const raw = attr(node, name);
    if (raw === null) return { present: false, value: undefined };
    const token = raw.slice(0, 16).trim().toLowerCase();
    return { present: true, value: token === 'true' ? true : token === 'false' ? false : undefined };
  }

  function checkedOf(node, role) {
    if (!CHECKABLE.has(role)) return undefined;
    const aria = ariaBoolean(node, 'aria-checked');
    if (aria.present) return aria.value;
    const checked = prop(node, 'checked');
    if (typeof checked === 'boolean') return checked;
    return undefined;
  }

  function selectedOf(node, role) {
    const aria = ariaBoolean(node, 'aria-selected');
    if (aria.present) return aria.value;
    if (!SELECTABLE.has(role)) return undefined;
    const selected = prop(node, 'selected');
    return typeof selected === 'boolean' ? selected : undefined;
  }

  function expandedOf(node) {
    const aria = ariaBoolean(node, 'aria-expanded');
    if (aria.present) return aria.value;
    if (localName(node) === 'details') {
      const open = prop(node, 'open');
      if (typeof open === 'boolean') return open;
    }
    return undefined;
  }

  function describe(node, _secrets) {
    try {
      if (!isElement(node)) return none();
      const name = localName(node);
      // Never let an authored role claim an unsupported container was inspected.
      if (OUTSIDE_SURFACE.has(name)) return none();
      if (insideHiddenTree(node)) return none();
      if (privateField(node) || intrinsicallyPrivate(node)) return none();
      if (!visible(node)) return none();
      const role = roleOf(node, name);
      if (role === 'none') return none();
      const result = { role, enabled: enabledOf(node) };
      const checked = checkedOf(node, role);
      if (checked !== undefined) result.checked = checked;
      const selected = selectedOf(node, role);
      if (selected !== undefined) result.selected = selected;
      const expanded = expandedOf(node);
      if (expanded !== undefined) result.expanded = expanded;
      return result;
    } catch {
      return none();
    }
  }

  function label(node, secrets) {
    try {
      if (!isElement(node)) return '';
      if (OUTSIDE_SURFACE.has(localName(node))) return '';
      if (privateField(node) || intrinsicallyPrivate(node) || !visible(node)) return '';
      let raw = attr(node, 'aria-label');
      if (raw === null) {
        const labels = prop(node, 'labels');
        const first = labels && typeof labels === 'object' ? labels[0] : undefined;
        const labelled = prop(first, 'textContent');
        if (typeof labelled === 'string') raw = labelled;
      }
      if (raw === null && prop(node, 'isContentEditable') !== true) {
        raw = field(node) ? prop(node, 'placeholder') : prop(node, 'textContent');
      }
      if (typeof raw !== 'string') return '';
      const values = Array.isArray(secrets) ? secrets : [];
      const redacted = redact(raw, values, MAX_LABEL);
      return typeof redacted === 'string' ? redacted.slice(0, MAX_LABEL) : '';
    } catch {
      return '';
    }
  }

  function snapshotNodePolicy(node, options) {
    try {
      if (!node || prop(node, 'nodeType') !== 1) return 'accept';
      const blocked = (typeof node.matches === 'function' && node.matches(HIDDEN_TREE)) ||
        privateField(node) || intrinsicallyPrivate(node) || !visible(node);
      if (!blocked) return 'accept';
      let style = null;
      const computedStyle = options && typeof options === 'object' ? options.computedStyle : undefined;
      if (typeof computedStyle === 'function') style = computedStyle(node);
      else {
        const document = prop(node, 'ownerDocument');
        const view = document && prop(document, 'defaultView');
        if (view && typeof view.getComputedStyle === 'function') style = view.getComputedStyle(node);
        else if (typeof getComputedStyle === 'function') style = getComputedStyle(node);
      }
      if (style && prop(style, 'display') === 'contents') {
        const parentHidden = typeof node.closest === 'function' && node.closest(DISPLAY_CONTENTS_PARENTS);
        if (!parentHidden) return 'skip';
      }
      return 'reject';
    } catch {
      return 'reject';
    }
  }

  function conditionOf(request) {
    if (typeof request === 'string') return request.slice(0, 32).trim().toLowerCase();
    if (!request || typeof request !== 'object') return '';
    const condition = request.condition ?? request.kind ?? request.type;
    return typeof condition === 'string' ? condition.slice(0, 32).trim().toLowerCase() : '';
  }

  function queryOf(request, condition) {
    if (request && typeof request === 'object') {
      if (request.query !== undefined) return request.query;
      if (request.value !== undefined) return request.value;
      if (condition === 'text' && typeof request.text === 'string') return request.text;
      if (condition === 'url') return request.urlIncludes ?? request.url;
      if (condition === 'element') {
        const role = typeof request.role === 'string' ? request.role : undefined;
        const name = typeof request.name === 'string' ? request.name : undefined;
        const label = typeof request.label === 'string' ? request.label : undefined;
        if (role !== undefined || name !== undefined || label !== undefined) {
          return { role, name, label };
        }
      }
    }
    return undefined;
  }

  function bounded(value, limit) {
    return typeof value === 'string' ? value.slice(0, limit) : '';
  }

  function snapshotText(snapshot) {
    const text = typeof snapshot.text === 'string' ? snapshot.text : snapshot.visibleText;
    return bounded(text, MAX_WAIT_TEXT);
  }

  function snapshotUrl(snapshot) {
    return bounded(typeof snapshot.url === 'string' ? snapshot.url : snapshot.href, MAX_WAIT_URL);
  }

  function elementList(snapshot) {
    const list = Array.isArray(snapshot.elements) ? snapshot.elements
      : Array.isArray(snapshot.observations) ? snapshot.observations
      : Array.isArray(snapshot.rows) ? snapshot.rows
      : Array.isArray(snapshot.items) ? snapshot.items
      : [];
    return list.slice(0, MAX_ELEMENTS);
  }

  function fieldString(element, keys, limit) {
    if (!element || typeof element !== 'object') return '';
    for (const key of keys) {
      const value = element[key];
      if (typeof value === 'string') return value.slice(0, limit);
    }
    return '';
  }

  function elementMatches(element, query) {
    if (typeof element === 'string') {
      element = { label: element };
    }
    if (!element || typeof element !== 'object') return false;
    const role = fieldString(element, ['role'], 64).toLowerCase();
    const labelText = fieldString(element, ['label', 'name', 'accessibleName', 'text'], 200);
    const labelLower = labelText.toLowerCase();
    if (typeof query === 'string') {
      const needle = query.slice(0, MAX_ELEMENT_QUERY).trim().toLowerCase();
      if (!needle) return false;
      return role.includes(needle) || labelLower.includes(needle) ||
        (role + ' ' + labelLower).includes(needle);
    }
    if (!query || typeof query !== 'object' || Array.isArray(query)) return false;
    let specified = false;
    let matched = true;
    const want = (key) => Object.prototype.hasOwnProperty.call(query, key);
    if (want('role') && typeof query.role === 'string' && query.role.trim()) {
      specified = true;
      matched = matched && role === query.role.slice(0, 64).trim().toLowerCase();
    }
    for (const key of ['name', 'label', 'text']) {
      if (want(key) && typeof query[key] === 'string' && query[key].trim()) {
        specified = true;
        matched = matched && labelLower.includes(query[key].slice(0, MAX_ELEMENT_QUERY).trim().toLowerCase());
      }
    }
    for (const key of ['enabled', 'checked', 'selected', 'expanded']) {
      if (want(key) && typeof query[key] === 'boolean') {
        specified = true;
        matched = matched && element[key] === query[key];
      }
    }
    return specified && matched;
  }

  function matchesWait(request, sanitizedSnapshot) {
    try {
      const condition = conditionOf(request);
      if (!condition) return false;
      const query = queryOf(request, condition);
      if (condition === 'ready') {
        const state = typeof document !== 'undefined' && document ? document.readyState : undefined;
        const requested = typeof query === 'string' ? query.slice(0, 16).trim().toLowerCase() : '';
        const wanted = /^(loading|interactive|complete)$/.test(requested) ? requested : 'complete';
        return state === wanted;
      }
      if (!sanitizedSnapshot || typeof sanitizedSnapshot !== 'object') return false;
      if (condition === 'text') {
        if (typeof query !== 'string' || query.length === 0 || query.length > MAX_WAIT_QUERY) return false;
        return snapshotText(sanitizedSnapshot).includes(query);
      }
      if (condition === 'url') {
        if (typeof query !== 'string' || query.length === 0 || query.length > MAX_WAIT_QUERY) return false;
        return snapshotUrl(sanitizedSnapshot).includes(query);
      }
      if (condition === 'element') {
        if (query === undefined || query === null) return false;
        const elements = elementList(sanitizedSnapshot);
        for (const element of elements) {
          if (elementMatches(element, query)) return true;
        }
        return false;
      }
      return false;
    } catch {
      return false;
    }
  }


  // OBS-04 handoff (CEF-owned; this module deliberately does not route CEF):
  // The parent owns a per-(tab, document, frame) registry:
  //   { tabId, documentId, frameId, processId, routingId, epoch,
  //     originKey, contextId, worldName }
  // `originKey` is an opaque CEF/runtime key, never a URL. Create one isolated
  // world per frame/document, for example
  //   worldName = `threadbear-direct:${documentId}:${frameId}`
  // and invalidate it on frame detach, document load, process swap or epoch
  // change. Never run frame B's request in frame A's world, and never use the
  // top frame's world for a child frame.
  //
  // Request envelope sent through the existing PanelPage receiver:
  //   { requestId: string, tabId: string,
  //     operation: "observe"|"get"|"is"|"locate"|"highlight"|"wait",
  //     identity: { tabId, documentId, frameId, processId, routingId, epoch },
  //     input: object, deadline: number }
  // Response envelope:
  //   { requestId: string, identity: same six fields, status, result?, reason? }
  // The receiver must require requestId equality and sameFrameIdentity() before
  // reading result, then recheck the live frame/document registry. A late or
  // mismatched reply is dropped; it never falls back to another frame.
  //
  // Same-origin child frames still get their own isolated world. A cross-origin
  // frame has a different processId/routingId and is not observable here; return
  // not_executed with "cross-origin frame" rather than claiming success. Closed
  // shadow roots, detached targets and unknown shadow modes also fail closed.
  const CAPABILITIES = Object.freeze({
    openShadow: 'explicit',
    closedShadow: false,
    detachedTargets: false,
    crossOriginFrames: false,
    rawHtml: false,
    arbitrarySelectors: false,
  });

  function refuse(reason) {
    return { status: 'not_executed', reason };
  }

  function validRef(value) {
    return typeof value === 'string' && value.length > 0 && value.length <= 80 &&
      /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(value);
  }

  const FRAME_IDENTITY_FIELDS = ['tabId', 'documentId', 'frameId', 'processId', 'routingId', 'epoch'];

  function sameFrameIdentity(expected, actual) {
    if (!expected || !actual || typeof expected !== 'object' || typeof actual !== 'object') return false;
    for (const field of FRAME_IDENTITY_FIELDS) {
      if (expected[field] === undefined || actual[field] === undefined) return false;
      if (expected[field] !== actual[field]) return false;
    }
    return true;
  }

  function frameRequestMatches(request, response) {
    if (!request || !response || typeof request !== 'object' || typeof response !== 'object') return false;
    if (typeof request.requestId !== 'string' || request.requestId.length === 0 ||
        request.requestId !== response.requestId) return false;
    return sameFrameIdentity(request.identity, response.identity);
  }

  function currentDocument(options) {
    const chosen = options && typeof options === 'object' ? options.document : undefined;
    if (chosen) return chosen;
    return typeof document !== 'undefined' && document ? document : null;
  }

  // Admission is deliberately identity-only: visibility is the caller's policy,
  // while detached, cross-document/cross-origin and closed/open-shadow targets
  // fail here before any read or paint.
  function admitTarget(node, options) {
    if (!isElement(node)) return { ok: false, reason: 'The target is not an element.' };
    const settings = options && typeof options === 'object' ? options : {};
    const expectedDocument = currentDocument(settings);
    const owner = prop(node, 'ownerDocument');
    if (expectedDocument && owner && owner !== expectedDocument) {
      return { ok: false, reason: 'The target belongs to another document or cross-origin frame.' };
    }
    if (prop(node, 'isConnected') === false) {
      return { ok: false, reason: 'The target is detached.' };
    }
    let root = null;
    try {
      root = typeof node.getRootNode === 'function' ? node.getRootNode() : expectedDocument;
    } catch {
      return { ok: false, reason: 'The target shadow identity is unavailable.' };
    }
    let openShadow = false;
    for (let depth = 0; depth < 32 && root; depth++) {
      const host = prop(root, 'host');
      if (!host) break;
      const mode = prop(root, 'mode');
      if (mode === 'closed') return { ok: false, reason: 'The target is inside a closed shadow root.' };
      if (mode !== 'open') return { ok: false, reason: 'The target shadow root has no supported mode.' };
      openShadow = true;
      try {
        root = typeof host.getRootNode === 'function' ? host.getRootNode() : expectedDocument;
      } catch {
        return { ok: false, reason: 'The target shadow host is unavailable.' };
      }
    }
    if (expectedDocument && root && root !== expectedDocument) {
      if (prop(root, 'nodeType') === 9 || prop(root, 'defaultView')) {
        return { ok: false, reason: 'The target belongs to another document or cross-origin frame.' };
      }
      return { ok: false, reason: 'The target document identity does not match.' };
    }
    if (openShadow && settings.openShadow !== true) {
      return { ok: false, reason: 'Open shadow targets need the explicit open-shadow capability.' };
    }
    return { ok: true, openShadow };
  }

  function refsOf(options) {
    const refs = options && typeof options === 'object' ? options.refs : undefined;
    return refs instanceof Map ? refs : null;
  }

  function reverseRefs(refs) {
    const reverse = new Map();
    if (!refs) return reverse;
    for (const [ref, node] of refs) {
      if (isElement(node) && !reverse.has(node)) reverse.set(node, ref);
    }
    return reverse;
  }

  // Never mint or renumber a ref here. A refFor answer is accepted only when it
  // still names this exact node in the parent's registry; otherwise the existing
  // registry key is used, or the observation carries no ref.
  function stableRef(node, options, reverse) {
    const refs = refsOf(options);
    const refFor = options && typeof options === 'object' ? options.refFor : undefined;
    if (typeof refFor === 'function') {
      let candidate;
      try {
        candidate = refFor(node);
      } catch {
        candidate = undefined;
      }
      if (validRef(candidate) && (!refs || refs.get(candidate) === node)) return candidate;
    }
    if (reverse && reverse.has(node)) return reverse.get(node);
    return null;
  }

  function composedParent(node) {
    const parent = prop(node, 'parentNode') ?? prop(node, 'parentElement') ?? prop(node, 'parent');
    if (parent) return parent;
    try {
      const root = typeof node.getRootNode === 'function' ? node.getRootNode() : null;
      return prop(root, 'host') ?? null;
    } catch {
      return null;
    }
  }

  function contains(scope, target) {
    let node = target;
    for (let depth = 0; node && depth < 1024; depth++) {
      if (node === scope) return true;
      node = composedParent(node);
    }
    return false;
  }

  function distanceFrom(scope, target) {
    let node = target;
    for (let depth = 0; node && depth < 1024; depth++) {
      if (node === scope) return depth;
      node = composedParent(node);
    }
    return -1;
  }

  function tree(root, options) {
    try {
      const settings = options && typeof options === 'object' ? options : {};
      if (settings.identity !== undefined || settings.current !== undefined) {
        if (!sameFrameIdentity(settings.identity, settings.current)) {
          return refuse('The frame/document identity changed before the structured snapshot.');
        }
      }
      const depth = settings.depth === undefined ? 4 : settings.depth;
      if (!Number.isInteger(depth) || depth < 0 || depth > MAX_TREE_DEPTH) {
        return refuse(`Snapshot depth must be an integer from 0 to ${MAX_TREE_DEPTH}.`);
      }
      const shadow = settings.shadow === undefined ? 'none' : settings.shadow;
      if (shadow !== 'none' && shadow !== 'open') {
        return refuse('Only the explicit open-shadow capability is supported.');
      }
      const delta = settings.delta === undefined ? false : settings.delta;
      if (typeof delta !== 'boolean') return refuse('Snapshot delta must be a boolean.');
      const includeText = settings.includeText !== false;
      const maxNodes = settings.maxNodes === undefined ? MAX_TREE_NODES : settings.maxNodes;
      const maxChildren = settings.maxChildren === undefined ? MAX_TREE_CHILDREN : settings.maxChildren;
      const maxName = settings.maxName === undefined ? MAX_TREE_NAME : settings.maxName;
      if (!Number.isInteger(maxNodes) || maxNodes < 1 || maxNodes > MAX_TREE_NODES) {
        return refuse(`Snapshot maxNodes must be an integer from 1 to ${MAX_TREE_NODES}.`);
      }
      if (!Number.isInteger(maxChildren) || maxChildren < 1 || maxChildren > MAX_TREE_CHILDREN) {
        return refuse(`Snapshot maxChildren must be an integer from 1 to ${MAX_TREE_CHILDREN}.`);
      }
      if (!Number.isInteger(maxName) || maxName < 1 || maxName > MAX_TREE_NAME) {
        return refuse(`Snapshot maxName must be an integer from 1 to ${MAX_TREE_NAME}.`);
      }

      let scope = settings.scope;
      if (settings.scopeRef !== undefined) {
        if (!validRef(settings.scopeRef)) return refuse('The snapshot scope ref is malformed.');
        const refs = refsOf(settings);
        if (!refs || !refs.has(settings.scopeRef)) {
          return refuse('The snapshot scope ref is stale or belongs to another tab.');
        }
        scope = refs.get(settings.scopeRef);
      }
      if (!scope) scope = root;
      if (!scope) return refuse('There is no visible root to observe.');
      const admission = admitTarget(scope, { ...settings, openShadow: shadow === 'open' });
      if (!admission.ok) return refuse(admission.reason);

      const secrets = Array.isArray(settings.secrets) ? settings.secrets : [];
      const refs = refsOf(settings);
      const reverse = reverseRefs(refs);
      const state = { visited: 0, truncated: false, blocked: false };

      function childrenOf(node) {
        const childNodes = prop(node, 'childNodes');
        if (childNodes && typeof childNodes.length === 'number') {
          return Array.from(childNodes);
        }
        const children = prop(node, 'children');
        return children && typeof children.length === 'number' ? Array.from(children) : [];
      }

      function buildChildren(node, level) {
        if (level >= depth) {
          if (childrenOf(node).length) state.truncated = true;
          return [];
        }
        if (localName(node) === 'select') return [];
        const source = childrenOf(node);
        const kept = [];
        let textRun = '';
        const flushText = () => {
          if (!textRun) return;
          const text = redact(textRun, secrets, maxName);
          textRun = '';
          if (!text) return;
          state.visited++;
          kept.push({ role: 'text', name: text, depth: level + 1 });
        };
        for (let index = 0; index < source.length; index++) {
          if (index >= maxChildren) {
            state.truncated = true;
            break;
          }
          const child = source[index];
          if (prop(child, 'nodeType') === 3) {
            if (includeText) {
              // Join adjacent text before redaction so a value split between
              // text nodes cannot leave either half in the tree.
              textRun += prop(child, 'textContent') ?? '';
              if (textRun.length > 16_000) {
                textRun = textRun.slice(0, 16_000);
                state.truncated = true;
              }
            }
            continue;
          }
          flushText();
          const built = build(child, level + 1, false);
          if (built) kept.push(built);
        }
        flushText();
        if (shadow === 'open' && prop(node, 'shadowRoot')) {
          const shadowRoot = prop(node, 'shadowRoot');
          if (prop(shadowRoot, 'mode') === 'closed' || prop(node, 'closedShadow') === true) {
            state.blocked = true;
          } else {
            const shadowSource = childrenOf(shadowRoot);
            for (let index = 0; index < shadowSource.length; index++) {
              if (index >= maxChildren) {
                state.truncated = true;
                break;
              }
              const child = build(shadowSource[index], level + 1, false);
              if (child) kept.push(child);
            }
          }
        } else if (prop(node, 'closedShadow') === true) {
          state.blocked = true;
        }
        return kept;
      }

      function build(node, level, isScope) {
        if (state.visited >= maxNodes) {
          state.truncated = true;
          return null;
        }
        if (prop(node, 'nodeType') === 3) {
          if (!includeText) return null;
          const text = redact(prop(node, 'textContent') ?? '', secrets, maxName);
          if (!text) return null;
          state.visited++;
          return { role: 'text', name: text, depth: level };
        }
        if (!isElement(node)) return null;
        if (!isScope) {
          const policy = snapshotNodePolicy(node);
          if (policy === 'reject') return null;
          if (policy === 'skip') return buildChildren(node, level);
        }
        if (prop(node, 'closedShadow') === true) {
          state.blocked = true;
          return null;
        }
        const role = roleOf(node, localName(node));
        if (role === 'none') return null;
        const description = describe(node, secrets);
        if (description.role === 'none') return null;
        const ref = stableRef(node, settings, reverse);
        const name = label(node, secrets);
        const entry = {
          role: description.role,
          name: name.slice(0, maxName),
          depth: level,
          enabled: description.enabled,
        };
        if (ref) entry.ref = ref;
        if (description.checked !== undefined) entry.checked = description.checked;
        if (description.selected !== undefined) entry.selected = description.selected;
        if (description.expanded !== undefined) entry.expanded = description.expanded;
        state.visited++;
        entry.children = buildChildren(node, level);
        return entry;
      }

      let observed = build(scope, 0, true);
      if (state.blocked) {
        return refuse('A closed shadow root prevents a safe structured snapshot.');
      }
      if (settings.interactive === true) {
        const prune = (entry) => {
          if (!entry) return null;
          const children = (entry.children ?? []).map(prune).filter(Boolean);
          if (!entry.ref && entry.role !== 'text' && children.length === 0) return null;
          return { ...entry, children };
        };
        observed = prune(observed);
      }
      const flat = flatten(observed);
      const lines = linesOf(flat);
      const result = {
        status: 'done',
        tree: observed,
        flat,
        lines,
        nodes: flat.length,
        truncated: state.truncated,
        depth,
        shadow,
        scopeRef: settings.scopeRef ?? null,
        identity: settings.identity ?? null,
      };
      if (delta) {
        const before = previousLines(settings.previous);
        result.delta = before === null ? { kind: 'full', lines } : deltaLines(before, lines);
      }
      return result;
    } catch {
      return refuse('The structured snapshot could not be read.');
    }
  }

  function flatten(entry) {
    const out = [];
    const visit = (node, parentRef) => {
      if (!node) return;
      const copy = { ...node, parentRef: parentRef ?? null };
      delete copy.children;
      out.push(copy);
      if (out.length > MAX_TREE_NODES) return;
      for (const child of node.children ?? []) visit(child, copy.ref ?? parentRef ?? null);
    };
    visit(entry, null);
    return out.slice(0, MAX_TREE_NODES);
  }

  function lineOf(entry) {
    const flags = [
      entry.enabled === false ? 'disabled' : '',
      entry.checked === true ? 'checked' : '',
      entry.selected === true ? 'selected' : '',
      entry.expanded === true ? 'expanded' : '',
    ].filter(Boolean).join(' ');
    const name = typeof entry.name === 'string' && entry.name ? ` ${JSON.stringify(entry.name)}` : '';
    const ref = entry.ref ? ` [ref=${entry.ref}]` : '';
    const line = `${'  '.repeat(entry.depth ?? 0)}${entry.role}${name}${ref}${flags ? ` [${flags}]` : ''}`;
    if (line.length <= 200) return line;
    const head = line.slice(0, 200);
    return entry.ref && !head.includes(`[ref=${entry.ref}]`) ? `${head}… [ref=${entry.ref}]` : `${head}…`;
  }

  function linesOf(flat) {
    return flat.map(lineOf).slice(0, MAX_TREE_NODES);
  }

  function previousLines(previous) {
    if (!previous || typeof previous !== 'object') return null;
    if (Array.isArray(previous.lines) && previous.lines.every(line => typeof line === 'string')) {
      return previous.lines.slice(0, MAX_TREE_NODES);
    }
    if (previous.tree) return linesOf(flatten(previous.tree));
    return null;
  }

  // A bounded line delta, not a DOM diff. It never changes either input.
  function deltaLines(previous, current) {
    const before = Array.isArray(previous) ? previous.slice(0, MAX_TREE_NODES) : [];
    const after = Array.isArray(current) ? current.slice(0, MAX_TREE_NODES) : [];
    let prefix = 0;
    while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix++;
    let suffix = 0;
    while (suffix < before.length - prefix && suffix < after.length - prefix &&
      before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) suffix++;
    if (prefix === before.length && prefix === after.length) return { kind: 'unchanged' };
    return {
      kind: 'delta',
      startLine: prefix,
      deleteCount: before.length - prefix - suffix,
      lines: after.slice(prefix, after.length - suffix),
    };
  }

  // The caller replaces refs/snapshot only after a complete, successful read.
  // A failed or partial candidate leaves the previous valid snapshot untouched.
  function commitSnapshot(previous, candidate) {
    const valid = candidate && typeof candidate === 'object' && candidate.status === 'done' &&
      ((candidate.tree !== undefined && candidate.tree !== null) || Array.isArray(candidate.elements)) &&
      (candidate.text === undefined || typeof candidate.text === 'string');
    if (!valid) return { committed: false, snapshot: previous, reason: 'The new snapshot was not complete.' };
    return { committed: true, snapshot: candidate };
  }

  function locate(request, context) {
    try {
      const query = typeof request === 'string' ? { ref: request } : request;
      const settings = context && typeof context === 'object' ? context : {};
      if (!query || typeof query !== 'object') return refuse('A locator request is required.');
      if (settings.identity !== undefined || settings.current !== undefined) {
        if (!sameFrameIdentity(settings.identity, settings.current)) {
          return refuse('The frame/document identity changed before the locator ran.');
        }
      }
      const openShadow = settings.openShadow === true || query.openShadow === true;
      const admissionSettings = { ...settings, openShadow };
      const refs = refsOf(settings);
      const reverse = reverseRefs(refs);

      if (query.ref !== undefined) {
        if (!validRef(query.ref)) return refuse('The element ref is malformed.');
        if (!refs || !refs.has(query.ref)) {
          return refuse('This element ref is stale or belongs to another tab. Take a fresh snapshot.');
        }
        const node = refs.get(query.ref);
        const admission = admitTarget(node, admissionSettings);
        if (!admission.ok) return refuse(admission.reason);
        let scopeNode = null;
        if (query.scopeRef !== undefined) {
          if (!validRef(query.scopeRef) || !refs.has(query.scopeRef)) {
            return refuse('The locator scope ref is stale or belongs to another tab.');
          }
          scopeNode = refs.get(query.scopeRef);
          if (!contains(scopeNode, node)) return refuse('The element ref is outside the requested scope.');
        }
        const anchor = scopeNode ?? settings.root ?? null;
        const distance = anchor ? distanceFrom(anchor, node) : 0;
        if (distance < 0) return refuse('The element ref is outside the requested scope.');
        if (query.depth !== undefined) {
          if (!Number.isInteger(query.depth) || query.depth < 0 || query.depth > MAX_TREE_DEPTH) {
            return refuse(`Locator depth must be an integer from 0 to ${MAX_TREE_DEPTH}.`);
          }
          if (distance > query.depth) return refuse('The element ref is deeper than the requested depth.');
        }
        return {
          status: 'done', ref: query.ref, node, depth: distance,
          scopeRef: query.scopeRef ?? null,
        };
      }

      const role = typeof query.role === 'string' ? query.role.slice(0, 64).trim().toLowerCase() : '';
      const name = typeof query.name === 'string' ? query.name.slice(0, MAX_ELEMENT_QUERY).trim().toLowerCase() : '';
      if (!role && !name) return refuse('A locator needs a ref, role or name.');
      let scope = settings.scope ?? settings.root;
      if (query.scopeRef !== undefined) {
        if (!validRef(query.scopeRef) || !refs || !refs.has(query.scopeRef)) {
          return refuse('The locator scope ref is stale or belongs to another tab.');
        }
        scope = refs.get(query.scopeRef);
      }
      if (!scope) return refuse('The locator scope is unavailable.');
      const scopeAdmission = admitTarget(scope, admissionSettings);
      if (!scopeAdmission.ok) return refuse(scopeAdmission.reason);
      const maxDepth = query.depth === undefined ? MAX_TREE_DEPTH : query.depth;
      if (!Number.isInteger(maxDepth) || maxDepth < 0 || maxDepth > MAX_TREE_DEPTH) {
        return refuse(`Locator depth must be an integer from 0 to ${MAX_TREE_DEPTH}.`);
      }
      const matches = [];
      let blocked = false;
      const visit = (node, level) => {
        if (level > maxDepth || matches.length > 128) return;
        if (prop(node, 'nodeType') === 3) return;
        if (!isElement(node)) return;
        if (node !== scope) {
          const policy = snapshotNodePolicy(node);
          if (policy === 'reject') return;
        }
        const description = describe(node, settings.secrets ?? []);
        if (description.role !== 'none') {
          const nodeRole = description.role.toLowerCase();
          const nodeName = label(node, settings.secrets ?? []).toLowerCase();
          if ((!role || nodeRole === role) && (!name || nodeName.includes(name))) {
            matches.push(node);
          }
        }
        if (prop(node, 'closedShadow') === true) {
          blocked = true;
          return;
        }
        const children = prop(node, 'childNodes');
        const list = children && typeof children.length === 'number' ? Array.from(children) : [];
        for (const child of list) visit(child, level + 1);
        if (openShadow && prop(node, 'shadowRoot')) {
          const shadowRoot = prop(node, 'shadowRoot');
          if (prop(shadowRoot, 'mode') === 'closed') {
            blocked = true;
            return;
          }
          const shadowChildren = prop(shadowRoot, 'childNodes');
          const shadowList = shadowChildren && typeof shadowChildren.length === 'number'
            ? Array.from(shadowChildren) : [];
          for (const child of shadowList) visit(child, level + 1);
        }
      };
      visit(scope, 0);
      if (blocked) return refuse('A closed shadow root prevents a safe locator.');
      if (matches.length === 0) return { status: 'not_found', reason: 'No admitted element matched the locator.' };
      if (matches.length > 1 && query.all !== true) {
        return { status: 'ambiguous', count: matches.length, reason: 'The locator matched more than one element.' };
      }
      if (query.all === true) {
        return {
          status: 'done', nodes: matches.slice(0, 128), count: matches.length,
          refs: matches.slice(0, 128).map(node => stableRef(node, settings, reverse)),
        };
      }
      return {
        status: 'done', node: matches[0], ref: stableRef(matches[0], settings, reverse),
        depth: distanceFrom(scope, matches[0]), scopeRef: query.scopeRef ?? null,
      };
    } catch {
      return refuse('The locator could not inspect this document.');
    }
  }

  const GET_ATTRIBUTES = new Set([
    'role', 'type', 'placeholder', 'aria-label', 'aria-expanded', 'aria-checked', 'aria-selected',
  ]);

  function rectOf(node) {
    try {
      const rect = typeof node.getBoundingClientRect === 'function' ? node.getBoundingClientRect() : null;
      if (!rect) return null;
      const values = [rect.left, rect.top, rect.width, rect.height];
      if (!values.every(value => typeof value === 'number' && Number.isFinite(value))) return null;
      return {
        x: Math.round(rect.left), y: Math.round(rect.top),
        width: Math.round(rect.width), height: Math.round(rect.height),
      };
    } catch {
      return null;
    }
  }

  function activeElement(node) {
    try {
      const root = typeof node.getRootNode === 'function' ? node.getRootNode() : null;
      const active = prop(root, 'activeElement');
      if (active) return active === node;
      const owner = prop(node, 'ownerDocument');
      return prop(owner, 'activeElement') === node;
    } catch {
      return false;
    }
  }

  function get(node, request, secrets) {
    try {
      const query = typeof request === 'string' ? { what: request } : request;
      if (!query || typeof query !== 'object') return refuse('A read request is required.');
      const what = typeof query.what === 'string' ? query.what.slice(0, 40).trim().toLowerCase() : '';
      if (!what) return refuse('A read request needs a property name.');
      const openShadow = query.openShadow === true;
      const admission = admitTarget(node, { ...query, openShadow });
      if (!admission.ok) return refuse(admission.reason);
      const values = Array.isArray(secrets) ? secrets : [];
      if (privateField(node) || intrinsicallyPrivate(node)) {
        return refuse('This field is protected and cannot be read.');
      }
      const description = describe(node, values);
      if (!visible(node) && what !== 'visible' && what !== 'attached') {
        return refuse('The target is not visible.');
      }
      if (what === 'role') return { status: 'done', what, value: description.role };
      if (what === 'name' || what === 'label') return { status: 'done', what, value: label(node, values) };
      if (what === 'text') {
        if (prop(node, 'isContentEditable') === true) return refuse('Editable text contents are not available.');
        const text = redact(prop(node, 'innerText') ?? prop(node, 'textContent') ?? '', values, 8_000);
        return { status: 'done', what, value: text };
      }
      if (what === 'value') {
        if (!field(node)) return refuse('Only a text field has a value.');
        return { status: 'done', what, value: redact(prop(node, 'value') ?? '', values, 8_000) };
      }
      if (what === 'tag') return { status: 'done', what, value: localName(node) };
      if (what === 'type') return { status: 'done', what, value: inputType(node) };
      if (what === 'box') {
        const rect = rectOf(node);
        return rect ? { status: 'done', what, value: rect } : refuse('The target has no readable box.');
      }
      if (what === 'attr' || what === 'attribute') {
        const attribute = typeof query.attribute === 'string' ? query.attribute.slice(0, 40).trim().toLowerCase() : '';
        if (!GET_ATTRIBUTES.has(attribute)) {
          return refuse('Only named, non-secret attributes can be read.');
        }
        const value = attr(node, attribute);
        return {
          status: 'done', what: 'attr', attribute,
          value: value === null ? null : redact(value, values, MAX_LABEL),
        };
      }
      if (what === 'checked') return { status: 'done', what, value: description.checked === true };
      if (what === 'selected') return { status: 'done', what, value: description.selected === true };
      if (what === 'expanded') return { status: 'done', what, value: description.expanded === true };
      if (what === 'enabled') return { status: 'done', what, value: description.enabled };
      if (what === 'visible') return { status: 'done', what, value: visible(node) };
      if (what === 'editable') {
        const editable = !prop(node, 'readOnly') && !prop(node, 'disabled') &&
          (field(node) || prop(node, 'isContentEditable') === true);
        return { status: 'done', what, value: editable };
      }
      if (what === 'readonly') return { status: 'done', what, value: prop(node, 'readOnly') === true };
      if (what === 'focused') return { status: 'done', what, value: activeElement(node) };
      if (what === 'inviewport') {
        const rect = rectOf(node);
        const view = prop(prop(node, 'ownerDocument'), 'defaultView');
        const width = prop(view, 'innerWidth');
        const height = prop(view, 'innerHeight');
        return {
          status: 'done', what,
          value: Boolean(rect && rect.width > 0 && rect.height > 0 &&
            rect.x < width && rect.y < height && rect.x + rect.width > 0 && rect.y + rect.height > 0),
        };
      }
      return refuse('Unsupported read. Raw HTML, values from protected fields and arbitrary attributes are not exposed.');
    } catch {
      return refuse('The target could not be read.');
    }
  }

  function is(node, request, secrets) {
    try {
      const query = typeof request === 'string' ? { what: request } : request;
      if (!query || typeof query !== 'object') return refuse('A predicate request is required.');
      const what = typeof query.what === 'string' ? query.what.slice(0, 40).trim().toLowerCase() : '';
      if (!what) return refuse('A predicate request needs a state name.');
      if (!isElement(node)) return refuse('The target is not an element.');
      if (what === 'attached') return { status: 'done', what, matched: prop(node, 'isConnected') !== false };
      if (what === 'detached') return { status: 'done', what, matched: prop(node, 'isConnected') === false };
      const admission = admitTarget(node, { ...query, openShadow: query.openShadow === true });
      if (!admission.ok) return refuse(admission.reason);
      const values = Array.isArray(secrets) ? secrets : [];
      if ((privateField(node) || intrinsicallyPrivate(node)) &&
          !['private', 'visible', 'hidden', 'enabled', 'disabled'].includes(what)) {
        return refuse('This field is protected and cannot be interrogated.');
      }
      const description = describe(node, values);
      if (what === 'private') return { status: 'done', what, matched: privateField(node) || intrinsicallyPrivate(node) };
      if (what === 'visible') return { status: 'done', what, matched: visible(node) };
      if (what === 'hidden') return { status: 'done', what, matched: !visible(node) };
      if (what === 'enabled') return { status: 'done', what, matched: description.enabled };
      if (what === 'disabled') return { status: 'done', what, matched: !description.enabled };
      if (what === 'checked') return { status: 'done', what, matched: description.checked === true };
      if (what === 'unchecked') return { status: 'done', what, matched: description.checked === false };
      if (what === 'selected') return { status: 'done', what, matched: description.selected === true };
      if (what === 'expanded') return { status: 'done', what, matched: description.expanded === true };
      if (what === 'collapsed') return { status: 'done', what, matched: description.expanded === false };
      if (what === 'editable') {
        return {
          status: 'done', what,
          matched: !prop(node, 'readOnly') && !prop(node, 'disabled') &&
            (field(node) || prop(node, 'isContentEditable') === true),
        };
      }
      if (what === 'readonly') return { status: 'done', what, matched: prop(node, 'readOnly') === true };
      if (what === 'focused') return { status: 'done', what, matched: activeElement(node) };
      if (what === 'inviewport') {
        const rect = rectOf(node);
        const view = prop(prop(node, 'ownerDocument'), 'defaultView');
        const width = prop(view, 'innerWidth');
        const height = prop(view, 'innerHeight');
        return {
          status: 'done', what,
          matched: Boolean(rect && rect.width > 0 && rect.height > 0 &&
            rect.x < width && rect.y < height && rect.x + rect.width > 0 && rect.y + rect.height > 0),
        };
      }
      if (what === 'empty') return { status: 'done', what, matched: label(node, values).length === 0 };
      if (what === 'openshadow') return { status: 'done', what, matched: admission.openShadow === true };
      return refuse('Unsupported predicate. Arbitrary page state and expressions are not evaluated.');
    } catch {
      return refuse('The target predicate could not be read.');
    }
  }

  const HIGHLIGHT_COLORS = Object.freeze({
    accent: 'rgba(59, 130, 246, 0.95)',
    danger: 'rgba(220, 38, 38, 0.95)',
    success: 'rgba(22, 163, 74, 0.95)',
  });
  const HIGHLIGHT_BACKGROUNDS = Object.freeze({
    accent: 'rgba(59, 130, 246, 0.12)',
    danger: 'rgba(220, 38, 38, 0.12)',
    success: 'rgba(22, 163, 74, 0.12)',
  });
  const highlights = new Map();
  let nextHighlight = 1;

  function removeHighlight(entry) {
    if (!entry) return;
    if (entry.timer !== null && clearTimer) {
      try { clearTimer(entry.timer); } catch {}
    }
    entry.timer = null;
    try {
      if (entry.overlay && typeof entry.overlay.remove === 'function') entry.overlay.remove();
      else {
        const parent = entry.overlay && entry.overlay.parentNode;
        if (parent && typeof parent.removeChild === 'function') parent.removeChild(entry.overlay);
      }
    } catch {}
    highlights.delete(entry.id);
  }

  function clearHighlights() {
    const entries = [...highlights.values()];
    for (const entry of entries) removeHighlight(entry);
    return { status: 'done', phase: 'cleared', cleared: entries.length };
  }

  // The highlight is one fixed, pointer-transparent overlay. It reads a rect,
  // never writes to the target, scrolls, creates comments or replaces HTML; it
  // is removed by its bounded timer, clearHighlights() or a later hide phase.
  // The parent should pass `layer` from its CEF overlay host when it has one;
  // documentElement is only the in-page fallback, and a fixed child there must
  // not be treated as part of the page's authoritative layout.
  function highlight(node, options) {
    try {
      const settings = options && typeof options === 'object' ? options : {};
      const phase = settings.phase === undefined ? 'show' : settings.phase;
      if (phase !== 'show' && phase !== 'hide') {
        return refuse('Highlight phase must be show or hide.');
      }
      const durationMs = settings.durationMs === undefined ? 800 : settings.durationMs;
      if (!Number.isInteger(durationMs) || durationMs < MIN_HIGHLIGHT_MS || durationMs > MAX_HIGHLIGHT_MS) {
        return refuse(`Highlight durationMs must be an integer from ${MIN_HIGHLIGHT_MS} to ${MAX_HIGHLIGHT_MS}.`);
      }
      const throttleMs = settings.throttleMs === undefined ? 250 : settings.throttleMs;
      if (!Number.isInteger(throttleMs) || throttleMs < 0 || throttleMs > MAX_THROTTLE_MS) {
        return refuse(`Highlight throttleMs must be an integer from 0 to ${MAX_THROTTLE_MS}.`);
      }
      const color = settings.color === undefined ? 'accent' : settings.color;
      if (typeof color !== 'string' || !Object.prototype.hasOwnProperty.call(HIGHLIGHT_COLORS, color)) {
        return refuse('Highlight color must be accent, danger or success.');
      }
      if (phase === 'hide') {
        let entry = typeof settings.id === 'string' ? highlights.get(settings.id) : null;
        if (!entry && settings.ref !== undefined) {
          entry = [...highlights.values()].find(candidate => candidate.ref === settings.ref) ?? null;
        }
        if (!entry && node) entry = [...highlights.values()].find(candidate => candidate.node === node) ?? null;
        if (!entry) return { status: 'done', phase: 'cleared', cleared: false };
        const id = entry.id;
        removeHighlight(entry);
        return { status: 'done', phase: 'cleared', cleared: true, id };
      }
      if (!isElement(node)) return refuse('The highlight target is not an element.');
      const admission = admitTarget(node, { ...settings, openShadow: settings.openShadow === true });
      if (!admission.ok) return refuse(admission.reason);
      if (privateField(node) || intrinsicallyPrivate(node)) return refuse('The highlight target is protected.');
      if (!visible(node)) return refuse('The highlight target is not visible.');
      const ref = typeof settings.ref === 'string' && validRef(settings.ref) ? settings.ref
        : stableRef(node, settings, reverseRefs(settings.refs));
      const existing = [...highlights.values()].find(entry => entry.node === node || (ref && entry.ref === ref));
      const at = typeof now() === 'number' ? now() : Date.now();
      if (existing && at - existing.at < throttleMs) {
        return {
          status: 'done', phase: 'shown', id: existing.id, reused: true,
          durationMs: existing.expiresAt - existing.at, expiresAt: existing.expiresAt,
        };
      }
      const rect = rectOf(node);
      if (!rect || rect.width <= 0 || rect.height <= 0) return refuse('The highlight target has no visible box.');
      const owner = currentDocument(settings) ?? prop(node, 'ownerDocument');
      if (!owner || typeof owner.createElement !== 'function') return refuse('The page cannot draw a highlight.');
      const overlay = owner.createElement('div');
      if (!overlay || typeof overlay !== 'object') return refuse('The page cannot draw a highlight.');
      const style = prop(overlay, 'style');
      if (!style || typeof style !== 'object') return refuse('The page cannot draw a highlight.');
      try {
        if (typeof overlay.setAttribute === 'function') {
          overlay.setAttribute('aria-hidden', 'true');
          overlay.setAttribute('data-threadbear-highlight', '');
        }
        style.position = 'fixed';
        style.pointerEvents = 'none';
        style.boxSizing = 'border-box';
        style.zIndex = '2147483647';
        style.left = `${rect.x}px`;
        style.top = `${rect.y}px`;
        style.width = `${rect.width}px`;
        style.height = `${rect.height}px`;
        style.border = `2px solid ${HIGHLIGHT_COLORS[color]}`;
        style.background = HIGHLIGHT_BACKGROUNDS[color];
      } catch {
        return refuse('The page cannot style a highlight.');
      }
      const parent = settings.layer ?? prop(owner, 'documentElement') ?? prop(owner, 'body');
      if (!parent || typeof parent.appendChild !== 'function') return refuse('The page has no layer for a highlight.');
      try {
        parent.appendChild(overlay);
      } catch {
        try {
          if (typeof overlay.remove === 'function') overlay.remove();
        } catch {}
        return refuse('The page refused the highlight overlay.');
      }
      const id = `highlight-${nextHighlight++}`;
      const entry = {
        id, node, ref, overlay, at, expiresAt: at + durationMs, timer: null,
      };
      const cleanup = () => removeHighlight(entry);
      if (setTimer) {
        try { entry.timer = setTimer(cleanup, durationMs) ?? null; } catch { entry.timer = null; }
      }
      highlights.set(id, entry);
      if (existing && existing.id !== id) removeHighlight(existing);
      while (highlights.size > MAX_HIGHLIGHTS) {
        const oldest = [...highlights.values()].sort((left, right) => left.at - right.at)[0];
        if (!oldest) break;
        removeHighlight(oldest);
      }
      return {
        status: 'done', phase: 'shown', id, durationMs, expiresAt: entry.expiresAt,
        reused: false,
      };
    } catch {
      return refuse('The highlight could not be drawn.');
    }
  }

  return {
    describe, matchesWait, label, snapshotNodePolicy, tree, flatten, deltaLines,
    commitSnapshot, locate, get, is, highlight, clearHighlights, sameFrameIdentity,
    frameRequestMatches, capabilities: CAPABILITIES,
  };
}

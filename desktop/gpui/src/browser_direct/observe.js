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
// from the existing isolated-world scope. It owns no refs, snapshots, timers,
// registries, listeners or page mutations. `visible`, `actionable`,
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

  const MAX_LABEL = 120;
  const MAX_WAIT_TEXT = 20_000;
  const MAX_WAIT_URL = 8_192;
  const MAX_WAIT_QUERY = 2_000;
  const MAX_ELEMENT_QUERY = 200;
  const MAX_ELEMENTS = 120;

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
      if (raw === null) {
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

  return { describe, matchesWait, label, snapshotNodePolicy };
}

// Element-specific direct input for the embedded Browser's isolated world.
// Adapted from Orca's browser-element-functions.ts at
// 1d0435cbba5ac4665fe71b2db2e3486fb2920005 (FILL_ELEMENT_FUNCTION and
// SELECT_OPTION_TARGET_FUNCTION) and T3 Code's ServerBrowserPage.ts at
// 46c0db9b2753a4b3501c039be16ff0bac8d86000 (select, scroll and type).
// Copyright (c) 2026 Lovecast Inc. and T3 Tools Inc. (MIT; see ORCA-LICENSE
// and T3-LICENSE beside this file).
//
// The caller enters a Chromium isolated world for one document, after its own
// ref, deadline, permission and human-input gates. This file only plans and
// performs DOM work on the resolved element. It never sends OS keys or
// pointer events, borrows focus, reads the clipboard, or creates a registry.
//
// Typed transport is owned by the parent and is deliberately not performed
// here. A parent that dispatches trusted CEF input should use, in order:
//   pointer: Input.dispatchMouseEvent mouseMoved -> mousePressed ->
//            mouseReleased (button, clickCount, modifiers), and mouseWheel
//            for deltaX/deltaY;
//   keys:    Input.dispatchKeyEvent rawKeyDown/keyDown -> char text events ->
//            keyUp, preserving modifier bits and always ending held keys.
// A timed-out typing action must report the characters completed before the
// deadline as a partial result, not claim the whole value was inserted.
//
// Not handled here, because each needs the parent's trusted transport or an
// editing model this world must not borrow: click/hover/drag (T3
// ServerBrowserPage.ts click/clickTarget and hover), keydown-driven type
// (T3 typeKeys/type), keypress/chords (Orca agent-input-focus-guard), file
// input, selection/undo and clipboard. The exact-ref committed-text action
// lives in control.js beside the ref registry; it is not native key transport.
// Returning null for the rest keeps this helper narrow and leaves the existing
// parent routes in charge.

function makeDirectInput({ actionable, privateField, field, fill, hit }) {
  // The existing page-scroll route bounds a gesture to 3000 pixels. Container
  // scroll keeps the same bound so a page cannot turn one command into a jump
  // across a very large document.
  const MAX_SCROLL = 3000;

  const done = () => ({ status: 'done' });
  const refuse = reason => ({ status: 'not_executed', reason });
  const outcomeUnknown = reason => ({ status: 'outcome_unknown', reason });

  function isTag(el, localName) {
    return el.localName === localName || String(el.tagName).toLowerCase() === localName;
  }

  function optionDisabled(option) {
    if (option.disabled === true) return true;
    if (typeof option.matches === 'function') {
      try {
        if (option.matches(':disabled')) return true;
      } catch {}
    }
    const group = option.parentElement;
    return group?.localName === 'optgroup' && group.disabled === true;
  }

  function selectedValues(options) {
    return options.filter(option => option.selected).map(option => option.value);
  }

  function selectionMatches(options, values) {
    const after = selectedValues(options).sort();
    const expected = values.slice().sort();
    return after.length === expected.length &&
      after.every((value, index) => value === expected[index]);
  }

  function restoreSelection(options, selected) {
    for (let index = 0; index < options.length; index++) {
      try {
        options[index].selected = selected[index];
      } catch {}
    }
  }

  // Select a native <select> by explicit option value. Unlike T3's
  // ServerBrowserPage.select, a visible label is not a fallback: the contract
  // is option value only. Every value is checked before anything changes, so a
  // missing, disabled or ambiguous option, or more than one value for a single
  // select, leaves the complete old selection untouched.
  function selectOption(el, values) {
    if (!Array.isArray(values) || values.some(value => typeof value !== 'string')) {
      return refuse('Select values must be a list of option value strings.');
    }
    if (!isTag(el, 'select') || !el.options) {
      return refuse('This element is not a <select>; use a native select.');
    }
    if (privateField(el)) return refuse('This field is protected and cannot be changed.');
    if (!actionable(el)) return refuse('The element is unavailable or unsupported.');

    const single = el.multiple !== true;
    if (single && values.length !== 1) {
      return refuse('A single <select> needs exactly one option value.');
    }
    if (values.length !== new Set(values).size) {
      return refuse('The requested option value is ambiguous.');
    }

    const options = Array.from(el.options);
    const chosen = [];
    for (const value of values) {
      const matches = options.filter(option => option.value === value);
      if (matches.length === 0) {
        return refuse('A requested option value is missing.');
      }
      if (matches.length > 1) {
        return refuse('A requested option value is ambiguous.');
      }
      if (optionDisabled(matches[0])) {
        return refuse('A requested option value is disabled.');
      }
      chosen.push(matches[0]);
    }

    const before = options.map(option => option.selected);
    const wanted = new Set(chosen);
    try {
      for (const option of options) option.selected = wanted.has(option);
      if (!selectionMatches(options, values)) {
        restoreSelection(options, before);
        return refuse('The select rejected this selection.');
      }
    } catch {
      restoreSelection(options, before);
      return refuse('The select could not be changed.');
    }

    // The value is applied, so listeners have a real effect to observe. If they
    // change it again, or dispatching throws after that effect, the observable
    // result no longer confirms a clean success; do not restore over their work.
    try {
      // These are ordinary page events, not trusted user events.
      el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } catch {
      return outcomeUnknown(
        'The selection was applied and its input/change events were dispatched, but dispatching threw before the observable selection could confirm.'
      );
    }
    if (!selectionMatches(options, values)) {
      return outcomeUnknown(
        'The selection was applied and its input/change listeners ran, but the observable selection did not confirm the requested options.'
      );
    }
    return done();
  }

  // Check/uncheck through the control's own activation behavior so radio groups,
  // indeterminate state, click handlers and native input/change events behave as
  // they do for a user. If the state already matches, do nothing: that preserves
  // user flags such as indeterminate instead of clearing them with a needless click.
  function setChecked(el, checked) {
    if (typeof checked !== 'boolean') return refuse('set_checked needs a boolean checked value.');
    const type = String(el.type).toLowerCase();
    const native = isTag(el, 'input') && (type === 'checkbox' || type === 'radio');
    if (!native) return refuse('This element is not a native checkbox or radio.');
    if (privateField(el)) return refuse('This field is protected and cannot be changed.');
    if (!actionable(el)) return refuse('The element is unavailable or unsupported.');
    if (el.checked === checked) return done();
    if (type === 'radio' && checked === false) {
      return refuse('A radio button cannot be unchecked directly; select another radio in its group.');
    }
    if (!hit(el)) {
      return refuse('The element is outside the viewport or covered. Scroll or take a fresh snapshot.');
    }

    // Prefer the prototype method so a page cannot replace the control's click
    // with a different action. The fallback only serves a host without the
    // native HTMLElement binding (for example, a narrow test double).
    const nativeClick = typeof HTMLElement === 'function' ? HTMLElement.prototype.click : null;
    try {
      if (typeof nativeClick === 'function') nativeClick.call(el);
      else if (typeof el.click === 'function') el.click();
      else return refuse('This control cannot be clicked.');
    } catch {
      // Dispatch may have happened before the page's handler threw. A retry
      // could click a second time, so report the possible effect instead.
      return outcomeUnknown(
        'The click was invoked, but its activation threw, so the checked result did not confirm; the page may already have handled it.'
      );
    }

    if (el.checked !== checked) {
      // The click may have run page listeners and input/change already. Do not
      // call it not executed, because a caller could safely retry that status.
      return outcomeUnknown(
        `The click was invoked, but the checked result did not confirm the requested ${checked ? 'checked' : 'unchecked'} state; the page may already have handled it.`
      );
    }
    return done();
  }

  // clear deliberately reuses the existing fill implementation, including its
  // native value setter, rejection check and input/change semantics. It never
  // selects-all and deletes with synthetic keys.
  function clear(el) {
    if (!field(el)) return refuse('This field cannot be cleared.');
    if (privateField(el)) return refuse('This field is protected and cannot be cleared.');
    if (!actionable(el)) return refuse('The element is unavailable or unsupported.');
    const error = fill(el, '');
    return error ? refuse(error) : done();
  }

  // Native nearest scrolling changes only what is needed to reveal the element,
  // so it is bounded by the viewport rather than jumping the document to a
  // centered position. Nested scroll containers are handled by the browser.
  function scrollIntoView(el) {
    if (!actionable(el)) return refuse('The element is unavailable or unsupported.');
    if (typeof el.scrollIntoView !== 'function') {
      return refuse('This element cannot be scrolled into view.');
    }
    try {
      el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    } catch {
      return refuse('The page could not scroll this element into view.');
    }
    return done();
  }

  // Scroll the resolved container itself. x and y are whole pixels within the
  // same bound as the page-scroll route; the browser clamps at the container's
  // real scroll extent. This never falls back to scrolling the page.
  function scrollContainer(el, x, y) {
    if (!Number.isInteger(x) || !Number.isInteger(y)) {
      return refuse('Scroll x and y must be integers.');
    }
    if (Math.abs(x) > MAX_SCROLL || Math.abs(y) > MAX_SCROLL) {
      return refuse(`Scroll x and y must be within -${MAX_SCROLL}..${MAX_SCROLL}.`);
    }
    if (!actionable(el)) return refuse('The element is unavailable or unsupported.');
    if (typeof el.scrollBy !== 'function') return refuse('This element cannot be scrolled.');
    try {
      el.scrollBy(x, y);
    } catch {
      return refuse('The page could not scroll this element.');
    }
    return done();
  }

  function run(request, el) {
    if (!request || typeof request !== 'object') return null;
    const action = request.action;
    if (action !== 'select' && action !== 'set_checked' && action !== 'clear' &&
        action !== 'scroll_into_view' && action !== 'scroll_container') {
      return null;
    }
    if (!el || typeof el !== 'object') return refuse('The element is no longer available.');
    if (action === 'select') return selectOption(el, request.values);
    if (action === 'set_checked') return setChecked(el, request.checked);
    if (action === 'clear') return clear(el);
    if (action === 'scroll_into_view') return scrollIntoView(el);
    return scrollContainer(el, request.x, request.y);
  }

  return run;
}

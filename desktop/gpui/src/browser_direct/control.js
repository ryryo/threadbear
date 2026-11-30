// Native value setter and input/change dispatch adapted from Orca's
// browser-element-functions.ts at 1d0435cbba5ac4665fe71b2db2e3486fb2920005.
// Copyright (c) 2026 Lovecast Inc. (MIT; see ORCA-LICENSE).
// Masked-field and open shadow root scan adapted from T3 Code's
// ServerBrowserPage.ts at 46c0db9b2753a4b3501c039be16ff0bac8d86000.
// Copyright (c) 2026 T3 Tools Inc. (MIT; see T3-LICENSE).
// The caller enters a Chromium isolated world specific to this document.
(() => {
  const MAX_ELEMENTS = 120;
  const MAX_NODES = 4000;
  const MAX_TEXT = 8000;
  const clickable = 'a[href], button, summary, input[type=checkbox], input[type=radio], input[type=submit], input[type=button], [role=button], [role=link]';
  const fields = 'input, textarea';
  const textType = /^(text|search|email|tel|url|number)$/;
  const sensitiveType = /pass(?:word|code)|secret|one.time|otp|(?:^|[\s_-])pin(?:code)?(?:$|[\s_-])|credit.card|cc-|cvv|cvc|token/i;
  let refs = new Map();
  let refLabels = new Map();
  let address;
  let epoch;
  let version = 0;
  let nativeClicks = null;
  let clearAgentHighlights = () => {};
  let ownsOverlay = () => false;
  const mutations = new MutationObserver(records => {
    // The renderer's host lives in the page, but its insertion or removal is
    // not a page mutation. Counting it would make a capture or action see a
    // version change that the page never made.
    const pageMutation = records.some(record => {
      if (ownsOverlay(record.target)) return false;
      const changed = [
        ...(record.addedNodes ? Array.from(record.addedNodes) : []),
        ...(record.removedNodes ? Array.from(record.removedNodes) : []),
      ];
      return !(changed.length > 0 && changed.every(node => ownsOverlay(node)));
    });
    if (pageMutation) version++;
  });
  const watch = root => mutations.observe(root, {
    subtree: true, attributes: true, characterData: true, childList: true,
  });
  watch(document);
  function invalidate() {
    refs = new Map();
    refLabels = new Map();
    nativeClicks = null;
    // A navigation or document replacement invalidates every ref, so an old
    // outline must never sit over the new page.
    clearAgentHighlights();
    version++;
  }
  window.navigation?.addEventListener('navigate', invalidate);
  for (const type of ['popstate', 'hashchange', 'pagehide']) window.addEventListener(type, invalidate);
  let lastHumanInput = -10000;

  for (const type of ['pointerdown', 'keydown', 'beforeinput', 'compositionstart', 'compositionupdate', 'compositionend']) {
    window.addEventListener(type, event => {
      if (!event.isTrusted) return;
      const now = performance.now();
      if (type === 'pointerdown' && nativeClicks && now <= nativeClicks.until &&
          event.button === 0 && Math.abs(event.clientX - nativeClicks.x) <= 2 &&
          Math.abs(event.clientY - nativeClicks.y) <= 2) {
        if (--nativeClicks.remaining === 0) nativeClicks = null;
        return;
      }
      nativeClicks = null;
      lastHumanInput = now;
    }, { capture: true, passive: true });
  }

  function brief(text, limit) {
    return String(text ?? '').slice(0, 16000).replace(/[\u200b\u00ad]/g, '').trim()
      .replace(/\s+/g, ' ').replace(/\bdata:[^\s"'<>]+/gi, '[embedded data]').slice(0, limit).toWellFormed();
  }

  function privateField(el) {
    const field = el.matches(fields);
    if (!field && !el.isContentEditable) return false;
    const mask = getComputedStyle(el).getPropertyValue('-webkit-text-security');
    return (mask !== '' && mask !== 'none') || (field && (
      ['password', 'hidden', 'file'].includes(el.type) ||
      sensitiveType.test([el.autocomplete, el.name, el.id, el.placeholder, el.getAttribute('aria-label')].join(' '))
    ));
  }

  // Similar to the source preview's DOTTED_SCRIPT, keep raw and normalized
  // values only inside this world. A page can repeat one in other visible text.
  function inspectPrivate() {
    const values = new Set();
    const editors = [];
    const roots = [document];
    let scanned = 0;
    let captureAllowed = true;
    for (let i = 0; i < roots.length; i++) {
      const walker = document.createTreeWalker(roots[i], NodeFilter.SHOW_ELEMENT);
      let el;
      while ((el = walker.nextNode())) {
        if (++scanned > MAX_NODES) return null;
        if (el.shadowRoot) {
          watch(el.shadowRoot);
          roots.push(el.shadowRoot);
        } else if (el.localName.includes('-')) {
          // It may have a closed shadow tree whose controls we cannot inspect.
          captureAllowed = false;
        }
        if (el.matches('iframe, frame, object, embed, [contenteditable]')) captureAllowed = false;
        if (i === 0 && editors.length < MAX_ELEMENTS && el.isContentEditable &&
            el.hasAttribute('contenteditable') && !el.parentElement?.isContentEditable && actionable(el)) {
          editors.push(el);
        }
        if (!privateField(el)) continue;
        if (el.type !== 'hidden' && visible(el)) captureAllowed = false;
        for (const raw of el.matches(fields) ? [el.value, el.defaultValue] : [el.textContent]) {
          if (typeof raw !== 'string' || !raw.trim()) continue;
          if (raw.length > 4000 || values.size >= 128) return null;
          values.add(raw);
          values.add(brief(raw, 4000));
        }
      }
    }
    return { values: [...values].filter(Boolean).sort((a, b) => b.length - a.length), captureAllowed, editors };
  }

  function redact(value, secrets, limit) {
    const text = brief(value, 16000);
    if (!secrets.length) return text.slice(0, limit).toWellFormed();

    // Joining separate DOM nodes can put whitespace inside a protected value.
    // Map compact matches back to the original text so other page text remains
    // usable. Mark all overlaps before replacing anything.
    const positions = [];
    const letters = [];
    for (let i = 0; i < text.length; i++) {
      if (/\s/.test(text[i])) continue;
      positions.push(i);
      letters.push(text[i]);
    }
    const compact = letters.join('');
    const edges = new Int32Array(text.length + 1);
    const needles = new Set(secrets.map(secret => secret.replace(/\s+/g, '')));
    for (const needle of needles) {
      if (!needle) continue;
      for (let at = compact.indexOf(needle); at !== -1; at = compact.indexOf(needle, at + 1)) {
        edges[positions[at]]++;
        edges[positions[at + needle.length - 1] + 1]--;
      }
    }

    const parts = [];
    let depth = 0;
    let start = 0;
    for (let i = 0; i < edges.length; i++) {
      if (!edges[i]) continue;
      const next = depth + edges[i];
      if (!depth && next) parts.push(text.slice(start, i), '[protected]');
      if (depth && !next) start = i;
      depth = next;
    }
    parts.push(text.slice(start));
    return parts.join('').slice(0, limit).toWellFormed();
  }

  function visible(el) {
    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    return Array.from(el.getClientRects()).some(rect => rect.width > 0 && rect.height > 0);
  }

  function field(el) {
    return el.localName === 'textarea' || (el.localName === 'input' && textType.test(el.type));
  }

  function fileInput(el) {
    return el instanceof HTMLInputElement && el.type === 'file';
  }

  function available(el) {
    return el.isConnected && el.ownerDocument === document && !el.closest('[inert], [aria-hidden="true"]') &&
      visible(el) && !el.matches(':disabled, [aria-disabled="true"]');
  }

  function actionable(el) {
    return available(el) && !privateField(el);
  }

  // The exact ref must still own focus. A shadow root reports its own active
  // element, and a nested contenteditable child still belongs to its root.
  function ownsFocus(el) {
    const active = el.getRootNode().activeElement;
    return active === el || Boolean(active && el.contains(active));
  }

  function offerableFile(el) {
    return fileInput(el) && available(el) && !el.closest('iframe, frame, object, embed');
  }

  function safeDestination(uri) {
    if (!uri) return true;
    try {
      const url = new URL(uri, location.href);
      return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password;
    } catch {
      return false;
    }
  }

  function safeSubmit(form, el) {
    const destination = el.hasAttribute('formaction') ? el.formAction : form?.action;
    const target = el.getAttribute('formtarget') ?? form?.target;
    return safeDestination(destination) && (!target || target.toLowerCase() === '_self');
  }

  function hitPoint(el) {
    const rects = Array.from(el.getClientRects());
    for (const rect of rects) {
      const left = Math.max(0, rect.left);
      const right = Math.min(innerWidth, rect.right);
      const top = Math.max(0, rect.top);
      const bottom = Math.min(innerHeight, rect.bottom);
      if (left >= right || top >= bottom) continue;
      const x = (left + right) / 2;
      const y = (top + bottom) / 2;
      const target = document.elementFromPoint(x, y);
      if (target === el || (target && el.contains(target))) {
        return { x, y, width: right - left, height: bottom - top, target };
      }
    }
    return null;
  }

  function hit(el) {
    return Boolean(hitPoint(el));
  }

  function nativeTargetBlocked(el) {
    if (el.closest('iframe, frame, object, embed, select, [inert], [aria-hidden="true"]')) return true;
    const input = el.closest('input, textarea');
    const control = el.closest('label')?.control;
    if ((input && privateField(input)) || (control && privateField(control))) return true;
    const link = el.closest('a[href]');
    if (link) {
      const target = link.getAttribute('target') ?? document.querySelector('base[target]')?.target;
      if (!safeDestination(link.href) || link.hasAttribute('download') || (target && target.toLowerCase() !== '_self')) {
        return true;
      }
    }
    const submit = el.closest('button, input');
    return Boolean(submit?.form && submit.type === 'submit' && !safeSubmit(submit.form, submit));
  }

  function nativePointerTarget(request) {
    const refused = { status: 'not_executed', reason: 'The native pointer target is stale, unavailable, or outside this view.' };
    if (Date.now() >= request.deadline || performance.now() - lastHumanInput < 1500 ||
        !['click', 'hover', 'wheel'].includes(request.kind)) return refused;
    const view = window.visualViewport;
    if (view && (view.scale !== 1 || view.offsetLeft !== 0 || view.offsetTop !== 0)) return refused;
    let point;
    if (request.ref !== undefined) {
      const el = location.href === address && request.epoch === epoch && refs.get(request.ref);
      if (!el || !actionable(el)) return refused;
      point = hitPoint(el);
    } else {
      const { x, y } = request;
      if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return refused;
      const target = document.elementFromPoint(x, y);
      if (target) point = { x, y, target };
    }
    if (!point || nativeTargetBlocked(point.target)) return refused;
    if (request.kind === 'click' && Number.isInteger(request.clicks) && request.clicks >= 1 && request.clicks <= 3) {
      nativeClicks = { x: point.x, y: point.y, remaining: request.clicks, until: performance.now() + 200 };
    }
    if (mutations.takeRecords().length) version++;
    return { status: 'done', x: point.x, y: point.y, width: point.width, height: point.height,
      viewportWidth: innerWidth, viewportHeight: innerHeight, devicePixelRatio,
      scrollX, scrollY, hit: true, protected: false, version };
  }

  // The only route that resolves a file input. It returns geometry and the
  // page's multiple flag, never a value, filename, path or file object. The
  // typed Browser command rechecks it immediately before the native click.
  function fileOfferTarget(request) {
    const refused = { status: 'not_executed', reason: 'The file offer target is stale, unavailable, or outside this view.' };
    if (Date.now() >= request.deadline || performance.now() - lastHumanInput < 1500) return refused;
    const view = window.visualViewport;
    if (view && (view.scale !== 1 || view.offsetLeft !== 0 || view.offsetTop !== 0)) return refused;
    const el = location.href === address && request.epoch === epoch && refs.get(request.ref);
    if (!offerableFile(el)) return refused;
    const point = hitPoint(el);
    if (!point) return refused;
    if (mutations.takeRecords().length) version++;
    return { status: 'done', x: point.x, y: point.y, width: point.width, height: point.height,
      viewportWidth: innerWidth, viewportHeight: innerHeight, devicePixelRatio,
      scrollX, scrollY, hit: true, protected: false, multiple: el.multiple === true, version };
  }

  // The exact production offer's one object lookup. It returns the actual
  // admitted ref's input from this isolated runtime's own refs map, not a node
  // found by coordinates. No caller function or selector is evaluated.
  function fileOfferObject(request) {
    if (Date.now() >= request.deadline || performance.now() - lastHumanInput < 1500) return null;
    const view = window.visualViewport;
    if (view && (view.scale !== 1 || view.offsetLeft !== 0 || view.offsetTop !== 0)) return null;
    const el = location.href === address && request.epoch === epoch && refs.get(request.ref);
    if (!offerableFile(el)) return null;
    if (!(el instanceof HTMLInputElement) || el.type !== 'file') return null;
    if (el.webkitdirectory || el.ownerDocument !== document || !el.isConnected) return null;
    if (el.multiple !== (request.multiple === true)) return null;
    if (!hitPoint(el)) return null;
    if (mutations.takeRecords().length) version++;
    return el;
  }

  function click(el) {
    if (!el.matches(clickable) || !actionable(el)) return 'Element is unavailable or unsupported.';
    if (!hit(el)) return 'The element is outside the viewport or covered. Scroll or take a fresh snapshot.';
    if (el.localName === 'a') {
      const target = el.getAttribute('target') ?? document.querySelector('base[target]')?.target;
      if (!safeDestination(el.href) || el.hasAttribute('download') || (target && target.toLowerCase() !== '_self')) {
        return 'This link opens another context or downloads a file.';
      }
    }
    if (el.form && el.type === 'submit' && !safeSubmit(el.form, el)) return 'This form opens another context.';
    HTMLElement.prototype.click.call(el);
    return null;
  }

  // The native setter keeps React's value tracker in step, the same setter
  // `fill` has used. It is shared so both exact-node form routes behave alike.
  function setFieldValue(el, value) {
    const prototype = el.localName === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(prototype, 'value').set;
    setter.call(el, value);
  }

  function fill(el, value) {
    if (!field(el) || !actionable(el) || el.readOnly) return 'This field cannot be filled.';
    const previous = el.value;
    setFieldValue(el, value);
    if (value !== '' && el.value === '') {
      setFieldValue(el, previous);
      return 'The field rejected this value.';
    }
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return null;
  }

  function truncated(value, room) {
    if (!Number.isInteger(room) || room <= 0) return '';
    let text = '';
    for (const character of value) {
      if (text.length + character.length > room) break;
      text += character;
    }
    return text;
  }

  // Committed text on one exact ref, without borrowing focus. This is a
  // renderer-side edit with honest synthetic events, not native typing: the
  // page sees one cancelable beforeinput, then one input, both isTrusted false.
  // No keydown/keyup, no change event and no Input.insertText/dispatchKeyEvent.
  // The exact ref must own focus before and after the page's beforeinput
  // handler, so a focus change refuses before anything is written.
  function insertText(el, value) {
    if (!(field(el) || el.isContentEditable) || el.readOnly) {
      return 'This element cannot take committed text.';
    }
    if (!ownsFocus(el)) return 'The exact field lost focus; nothing was inserted.';
    if (field(el) && el.localName === 'input' && /[\r\n]/.test(value)) {
      return 'Line breaks need a textarea or contenteditable target.';
    }
    const before = new InputEvent('beforeinput', {
      bubbles: true, composed: true, cancelable: true, inputType: 'insertText', data: value,
    });
    if (!el.dispatchEvent(before)) return 'The page canceled the text insertion.';
    // A page handler may move focus, replace the node, make it private or
    // change its editability. Check the exact node in this same task, before
    // the write, so no second field can receive the text.
    if (!el.isConnected || el.ownerDocument !== document || !actionable(el) ||
        el.readOnly || !(field(el) || el.isContentEditable) || !ownsFocus(el)) {
      return 'The exact field changed while preparing the text; nothing was inserted.';
    }
    if (field(el)) {
      if (el.localName === 'input' && /[\r\n]/.test(value)) {
        return 'Line breaks need a textarea or contenteditable target.';
      }
      const start = typeof el.selectionStart === 'number' ? el.selectionStart : el.value.length;
      const end = typeof el.selectionEnd === 'number' ? el.selectionEnd : start;
      const room = el.maxLength >= 0 ? Math.max(0, el.maxLength - (el.value.length - (end - start))) : value.length;
      const inserted = room < value.length ? truncated(value, room) : value;
      if (!inserted) return 'The field has no room for this text.';
      const previous = el.value;
      const next = previous.slice(0, start) + inserted + previous.slice(end);
      setFieldValue(el, next);
      if (el.value !== next) {
        setFieldValue(el, previous);
        return 'The field rejected this text.';
      }
      try {
        el.setSelectionRange(start + inserted.length, start + inserted.length);
      } catch {
        // Number and other value-only fields have no caret to restore.
      }
      el.dispatchEvent(new InputEvent('input', {
        bubbles: true, composed: true, inputType: 'insertText', data: inserted,
      }));
      return null;
    }
    // Contenteditable text is a DOM range insertion on the exact focused
    // node. It does not borrow focus, and its events stay synthetic.
    const selection = window.getSelection();
    if (!selection || !selection.rangeCount ||
        !el.contains(selection.anchorNode) || !el.contains(selection.focusNode)) {
      return 'The exact editable field has no selection; nothing was inserted.';
    }
    const range = selection.getRangeAt(0).cloneRange();
    range.deleteContents();
    const lines = value.replace(/\r\n?/g, '\n').split('\n');
    const fragment = document.createDocumentFragment();
    for (let index = 0; index < lines.length; index++) {
      if (index) fragment.appendChild(document.createElement('br'));
      if (lines[index]) fragment.appendChild(document.createTextNode(lines[index]));
    }
    const last = fragment.lastChild;
    range.insertNode(fragment);
    if (last) {
      const after = document.createRange();
      after.setStartAfter(last);
      after.collapse(true);
      selection.removeAllRanges();
      selection.addRange(after);
    }
    el.dispatchEvent(new InputEvent('input', {
      bubbles: true, composed: true, inputType: 'insertText', data: value,
    }));
    return null;
  }

  const observe = makeDirectObservation({ visible, actionable, privateField, redact, field });
  clearAgentHighlights = () => observe.clearHighlights();
  ownsOverlay = node => observe.ownsOverlay(node);
  const input = makeDirectInput({ actionable, privateField, field, fill, hit });

  function scrollable(el) {
    const style = getComputedStyle(el);
    return (el.scrollHeight > el.clientHeight && /^(auto|scroll)$/.test(style.overflowY)) ||
      (el.scrollWidth > el.clientWidth && /^(auto|scroll)$/.test(style.overflowX));
  }

  // The user-visible DOM only. Keep actual nodes for this snapshot and drop the
  // entire registry on the next one; never resolve a previous ref to a selector.
  // Open shadow roots are entered only when the caller asked for the explicit
  // capability, and a closed root is never traversed. Child frames are never
  // entered here; the Rust side gives each admitted frame its own world.
  function snapshot(id, nextEpoch, structured = false, remember = true, includeShadow = false) {
    const inspection = inspectPrivate();
    if (!inspection) return { status: 'not_executed', reason: 'This page could not be safely scanned for protected values.' };
    const secrets = inspection.values;
    const rows = [];
    const text = [];
    let length = 0;
    const lookAhead = secrets.reduce((max, secret) => Math.max(max, secret.length), 0);
    const textBudget = MAX_TEXT + lookAhead;
    const root = document.body;
    if (!root) return { status: 'not_executed', reason: 'The page has no loaded body.' };
    const candidates = new Map();
    const labels = new Map();
    const stack = [root];
    let visited = 0;
    let truncated = false;
    let blocked = false;
    const pushChildren = parent => {
      const children = parent && parent.childNodes;
      if (!children) return;
      for (let index = children.length - 1; index >= 0; index--) stack.push(children[index]);
    };
    while (stack.length) {
      if (visited++ >= MAX_NODES) {
        truncated = true;
        break;
      }
      const node = stack.pop();
      if (!node) continue;
      if (node.nodeType === Node.TEXT_NODE) {
        if (length <= textBudget) {
          // Join first so a protected value split between DOM nodes cannot leak.
          const value = brief(node.nodeValue, textBudget + 1);
          if (value) {
            text.push(value);
            length += value.length;
          }
        }
        continue;
      }
      if (!(node instanceof Element)) continue;
      // A file input publishes only its redacted label, ref, type and the
      // page's multiple flag. It never enters the ordinary actionable path,
      // which would expose value or open a click/fill route.
      if (fileInput(node)) {
        if (!offerableFile(node)) continue;
        if (candidates.size < MAX_ELEMENTS) {
          const ref = id + ':' + candidates.size;
          const label = redact(node.getAttribute('aria-label') ?? node.labels?.[0]?.textContent ??
            'File input', secrets, 120);
          candidates.set(ref, node);
          labels.set(ref, label);
          rows.push({ ref, label, click: false, fill: false, type: 'file', multiple: node.multiple });
        }
        continue;
      }
      let policy;
      if (structured) {
        if (node.parentElement?.closest('select')) policy = 'reject';
        else if (node instanceof HTMLSelectElement && actionable(node)) policy = 'accept';
        else policy = observe.snapshotNodePolicy(node);
      } else if (node.matches('script, style, select, iframe, frame, object, embed, [contenteditable], [inert], [aria-hidden="true"]') ||
          privateField(node) || !node.checkVisibility({ opacityProperty: true, visibilityProperty: true })) {
        // display:contents lacks its own box, but its children may be visible.
        policy = getComputedStyle(node).display === 'contents' &&
          !node.closest('[aria-hidden="true"], [inert]') ? 'skip' : 'reject';
      } else {
        policy = 'accept';
      }
      if (policy === 'reject') continue;
      if (policy === 'skip') {
        pushChildren(node);
        continue;
      }
      if (node instanceof HTMLElement && candidates.size < MAX_ELEMENTS && actionable(node)) {
        const canClick = node.matches(clickable);
        const canFill = field(node) && !node.readOnly;
        const canScroll = structured && scrollable(node);
        if (canClick || field(node) || (structured && node instanceof HTMLSelectElement) || canScroll) {
          const ref = id + ':' + candidates.size;
          const label = redact(node.getAttribute('aria-label') ?? node.labels?.[0]?.textContent ??
            (field(node) ? node.placeholder : node.textContent), secrets, 120);
          candidates.set(ref, node);
          labels.set(ref, label);
          rows.push({ ref, label, click: canClick, fill: canFill,
            ...(structured ? { ...observe.describe(node, secrets), ...(canScroll ? { scrollable: true } : {}) } : {}) });
        }
      }
      pushChildren(node);
      if (includeShadow) {
        if (node.closedShadow === true) {
          blocked = true;
        } else if (node.shadowRoot) {
          if (node.shadowRoot.mode === 'closed') blocked = true;
          else pushChildren(node.shadowRoot);
        }
      }
    }
    if (blocked) {
      return { status: 'not_executed', reason: 'A closed shadow root prevents a safe observation.' };
    }
    if (structured) {
      for (const el of inspection.editors) {
        if (candidates.size >= MAX_ELEMENTS) break;
        const ref = id + ':' + candidates.size;
        const label = redact(el.getAttribute('aria-label') || 'Editable text', secrets, 120);
        candidates.set(ref, el);
        labels.set(ref, label);
        rows.push({ ref, label, click: false, fill: false, role: 'textbox', enabled: true });
      }
    }
    const combined = redact(text.join(' '), secrets, MAX_TEXT);
    const result = { status: 'done', text: combined, elements: rows,
      truncated: truncated || candidates.size === MAX_ELEMENTS || length >= MAX_TEXT };
    if (remember && observe.commitSnapshot(null, result).committed) {
      // New refs replace the registry, so any outline addressed by the old
      // registry is stale before the swap.
      observe.clearHighlights();
      address = location.href;
      epoch = nextEpoch;
      refs = candidates;
      refLabels = labels;
    }
    return result;
  }

  // A child frame's owner may sit inside an open shadow root, where closest()
  // does not cross the shadow boundary. Walk the composed ancestors for the
  // same inert/aria-hidden refusal and keep the layout visibility check.
  function frameOwnerAdmitted(owner) {
    if (!owner || !owner.isConnected || !['iframe', 'frame'].includes(owner.localName) ||
        owner.ownerDocument === document || window.parent === window || !visible(owner)) return false;
    let node = owner;
    for (let depth = 0; node && depth < 32; depth++) {
      if (typeof node.matches === 'function' && node.matches('[inert], [aria-hidden="true"]')) return false;
      if (node === document) break;
      const root = typeof node.getRootNode === 'function' ? node.getRootNode() : null;
      node = root && root.host ? root.host : node.parentElement;
    }
    return true;
  }

  // OBS-06. The typed command is ref-bound: it takes exactly one live ref in
  // this tab's current document and nothing else. Its legend label comes from
  // the same snapshot's already-redacted row, never from the caller or a fresh
  // page read. The renderer owns the bounded overlay and its expiry.
  function highlightTarget(request) {
    const refused = { status: 'not_executed', reason: 'The highlight target is stale, unavailable, or outside this view.' };
    if (request.deadline !== undefined && Date.now() >= request.deadline) {
      return { status: 'not_executed', reason: 'The command expired before renderer dispatch.' };
    }
    if (typeof request.ref !== 'string') return refused;
    if (location.href !== address || request.epoch !== epoch) return refused;
    const target = refs.get(request.ref);
    if (!target) return refused;
    return observe.highlight(target, {
      document,
      refs,
      ref: request.ref,
      label: refLabels.get(request.ref) ?? '',
      durationMs: 2_000,
      openShadow: true,
      replace: true,
    });
  }

  function inspectElements(request) {
    const inspection = inspectPrivate();
    if (!inspection || !document.body) {
      return { status: 'not_executed', reason: 'The page could not be inspected safely.' };
    }
    const options = request.options;
    const activeRefs = location.href === address && request.epoch === epoch ? refs : new Map();
    const context = {
      refs: activeRefs, root: document.body, document, secrets: inspection.values,
      openShadow: options.openShadow === true,
    };
    if (options.operation === 'tree') {
      const result = observe.tree(document.body, {
        ...context, shadow: context.openShadow ? 'open' : 'none',
        depth: options.depth, scopeRef: options.scopeRef, maxNodes: 120, maxName: 120,
      });
      if (result.status !== 'done') return result;
      const text = result.lines.join('\n');
      return { status: 'done', text: text.slice(0, MAX_TEXT).toWellFormed(),
        truncated: result.truncated || text.length > MAX_TEXT };
    }
    const target = observe.locate({ ...options }, context);
    if (target.status === 'ambiguous') return { status: 'done', ambiguous: target.count };
    if (target.status === 'not_found') return { status: 'not_executed', reason: target.reason };
    if (target.status !== 'done') return target;
    if (options.operation === 'locate') {
      if (!target.ref) return { status: 'not_executed', reason: 'Take a fresh snapshot to create an element reference.' };
      return { status: 'done', ref: target.ref };
    }
    if (options.operation === 'get') return observe.get(target.node, options, inspection.values);
    if (options.operation === 'is') return observe.is(target.node, options, inspection.values);
    return { status: 'not_executed', reason: 'The inspection is unsupported.' };
  }

  // FIL-02 C1: one current snapshot ref to one public link. The caller never
  // supplies the URL or a byte count. The native plan repeats the same-origin,
  // no-fragment and no-credentials checks; this read only proves that the ref
  // names a visible, actionable link in the same document generation.
  function downloadTarget(request) {
    const refused = { status: 'not_executed', reason: 'The download link is stale, hidden, or outside this page.' };
    if (Date.now() >= request.deadline || performance.now() - lastHumanInput < 1500) return refused;
    if (location.href !== address || request.epoch !== epoch) return refused;
    const el = refs.get(request.ref);
    if (!el || !actionable(el) || !hit(el)) return refused;
    const name = el.localName;
    if (name !== 'a' && name !== 'area') return refused;
    if (!el.hasAttribute('href')) return refused;
    const target = el.getAttribute('target') ?? document.querySelector('base[target]')?.target;
    if (target && target.toLowerCase() !== '_self') return refused;
    if (!safeDestination(el.href)) return refused;
    const href = el.href;
    if (href.length > 4096 || href.includes('#') ||
        /[\u0000-\u001f\u007f]/.test(href)) return refused;
    return { status: 'done', href };
  }

  globalThis.threadbearDirect = (request) => {
    if (request.action === 'download_target') return downloadTarget(request);
    // Internal privacy-preflight accessor only. No agent, Runner or transport
    // schema exposes this action; Rust evaluates it with a fixed expression.
    if (request.action === 'highlight_root') return observe.overlayRoot();
    if (request.action === 'highlight') return highlightTarget(request);
    if (request.action === 'clear_highlights') return observe.clearHighlights();
    if (request.action === 'inspect_elements') return inspectElements(request);
    if (request.action === 'frame_observe') {
      const inspection = inspectPrivate();
      if (!inspection || !document.body) {
        return { status: 'not_executed', code: 'unavailable', reason: 'The child frame could not be inspected safely.' };
      }
      let owner = null;
      try {
        owner = window.frameElement;
      } catch {
        owner = null;
      }
      const admitted = frameOwnerAdmitted(owner);
      return observe.frameObservation(document.body, {
        ...request,
        document,
        secrets: inspection.values,
        admitted,
        treeDepth: request.treeDepth,
        frame: {
          frameId: request.identity?.frameId,
          documentId: request.identity?.documentId,
          status: 'committed',
          originKey: request.originKey,
          topOriginKey: request.topOriginKey,
          depth: request.depth,
          visible: admitted,
          admitted,
          closedShadow: false,
        },
      });
    }
    if (request.action === 'native_pointer_target') return nativePointerTarget(request);
    if (request.action === 'file_offer_target') return fileOfferTarget(request);
    if (request.action === 'file_offer_object') return fileOfferObject(request);
    if (request.action === 'snapshot' || request.action === 'observe') {
      return snapshot(request.id, request.epoch, request.action === 'observe', true,
        request.action === 'observe' && request.includeShadow === true);
    }
    if (request.action === 'probe_wait') {
      const source = request.condition === 'ready' || request.condition === 'url'
        ? { url: request.url }
        : snapshot(request.id, request.epoch, true, false, true);
      return { status: 'done', matched: observe.matchesWait(request, source) };
    }
    if (request.action === 'screenshot') {
      const inspection = inspectPrivate();
      if (!inspection?.captureAllowed || inspection.values.length) {
        return { status: 'not_executed', reason: 'This page may show sensitive or embedded input.' };
      }
      if (mutations.takeRecords().length) version++;
      return { status: 'done', version, x: scrollX, y: scrollY, width: innerWidth, height: innerHeight,
        scale: devicePixelRatio };
    }
    if (Date.now() >= request.deadline) {
      return { status: 'not_executed', reason: 'The command expired before renderer dispatch.' };
    }
    if (performance.now() - lastHumanInput < 1500) {
      return { status: 'not_executed', reason: 'The user is using this tab.' };
    }
    if (request.action === 'scroll') {
      window.scrollBy(0, request.pixels);
      return { status: 'done' };
    }
    const el = location.href === address && request.epoch === epoch ? refs.get(request.ref) : null;
    if (!el || !actionable(el)) return { status: 'not_executed', reason: 'Take a fresh snapshot of this tab.' };
    if (request.action === 'click' || request.action === 'fill') {
      const error = request.action === 'click' ? click(el) : fill(el, request.text);
      return error ? { status: 'not_executed', reason: error } : { status: 'done' };
    }
    if (request.action === 'insert_text') {
      const error = insertText(el, request.text);
      return error ? { status: 'not_executed', reason: error } : { status: 'done' };
    }
    return input(request, el) ?? { status: 'not_executed', reason: 'Unsupported element action.' };
  };
})();

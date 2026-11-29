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
  let address;
  let epoch;
  let version = 0;
  let nativeClicks = null;
  let keyboardReceipt = null;
  const mutations = new MutationObserver(() => { version++; });
  const watch = root => mutations.observe(root, {
    subtree: true, attributes: true, characterData: true, childList: true,
  });
  watch(document);
  function invalidate() {
    refs = new Map();
    nativeClicks = null;
    keyboardReceipt = null;
    version++;
  }
  window.navigation?.addEventListener('navigate', invalidate);
  for (const type of ['popstate', 'hashchange', 'pagehide']) window.addEventListener(type, invalidate);
  let lastHumanInput = -10000;

  for (const type of ['pointerdown', 'keydown', 'beforeinput', 'input', 'compositionstart', 'compositionupdate', 'compositionend']) {
    window.addEventListener(type, event => {
      if (!event.isTrusted) return;
      const now = performance.now();
      const keyboard = keyboardReceipt;
      if (keyboard && Date.now() < keyboard.deadline && event.target === keyboard.target) {
        if (keyboard.kind === 'text' && (type === 'beforeinput' || type === 'input') &&
            event.inputType === 'insertText') {
          if (type === 'input') keyboard.delivered = true;
          return;
        }
        if (keyboard.kind === 'enter' && type === 'keydown' && event.key === 'Enter' &&
            !event.altKey && !event.ctrlKey && !event.metaKey && event.shiftKey === keyboard.shift) {
          keyboard.delivered = true;
          return;
        }
        if (keyboard.kind === 'enter' && keyboard.delivered && type === 'beforeinput' &&
            (event.inputType === 'insertLineBreak' || event.inputType === 'insertParagraph' ||
             (event.inputType === 'insertText' && (event.data === '\r' || event.data === '\n')))) {
          return;
        }
      }
      if (type === 'input') return;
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
    return (mask !== '' && mask !== 'none') ||
      (field && ['password', 'hidden', 'file'].includes(el.type)) ||
      sensitiveType.test([el.autocomplete, el.name, el.id, el.placeholder, el.getAttribute('aria-label')].join(' '));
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

  function actionable(el) {
    return el.isConnected && el.ownerDocument === document && !el.closest('[inert], [aria-hidden="true"]') &&
      visible(el) && !privateField(el) && !el.matches(':disabled, [aria-disabled="true"]');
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

  function startKeyboardReceipt(request) {
    const el = location.href === address && request.epoch === epoch && refs.get(request.ref);
    if (Date.now() >= request.deadline || performance.now() - lastHumanInput < 1500 ||
        !el || !actionable(el) || document.activeElement !== el ||
        (!field(el) && !el.isContentEditable) || el.readOnly ||
        !['text', 'enter'].includes(request.kind)) {
      return { status: 'not_executed' };
    }
    keyboardReceipt = { id: request.id, target: el, kind: request.kind, shift: request.shift,
      deadline: Math.min(request.deadline, Date.now() + 3000), delivered: false };
    return { status: 'done' };
  }

  function finishKeyboardReceipt(id) {
    if (keyboardReceipt?.id !== id) return { delivered: false };
    const receipt = keyboardReceipt;
    keyboardReceipt = null;
    return { delivered: receipt.delivered && receipt.target.isConnected };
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

  function fill(el, value) {
    if (!field(el) || !actionable(el) || el.readOnly) return 'This field cannot be filled.';
    const prototype = el.localName === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(prototype, 'value').set;
    const previous = el.value;
    setter.call(el, value);
    if (value !== '' && el.value === '') {
      setter.call(el, previous);
      return 'The field rejected this value.';
    }
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return null;
  }

  const observe = makeDirectObservation({ visible, actionable, privateField, redact, field });
  const input = makeDirectInput({ actionable, privateField, field, fill, hit });

  function scrollable(el) {
    const style = getComputedStyle(el);
    return (el.scrollHeight > el.clientHeight && /^(auto|scroll)$/.test(style.overflowY)) ||
      (el.scrollWidth > el.clientWidth && /^(auto|scroll)$/.test(style.overflowX));
  }

  // The user-visible DOM only. Keep actual nodes for this snapshot and drop the
  // entire registry on the next one; never resolve a previous ref to a selector.
  function snapshot(id, nextEpoch, structured = false, remember = true) {
    const candidates = new Map();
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
    const nodes = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (structured) {
          if (node.parentElement?.closest('select')) return NodeFilter.FILTER_REJECT;
          if (node instanceof HTMLSelectElement && actionable(node)) return NodeFilter.FILTER_ACCEPT;
          switch (observe.snapshotNodePolicy(node)) {
            case 'accept': return NodeFilter.FILTER_ACCEPT;
            case 'skip': return NodeFilter.FILTER_SKIP;
            default: return NodeFilter.FILTER_REJECT;
          }
        }
        if (!(node instanceof Element)) return NodeFilter.FILTER_ACCEPT;
        if (node.matches('script, style, select, iframe, frame, object, embed, [contenteditable], [inert], [aria-hidden="true"]') ||
            privateField(node) || !node.checkVisibility({ opacityProperty: true, visibilityProperty: true })) {
          // display:contents lacks its own box, but its children may be visible.
          if (getComputedStyle(node).display === 'contents' && !node.closest('[aria-hidden="true"], [inert]')) return NodeFilter.FILTER_SKIP;
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    let node;
    let visited = 0;
    while (visited++ < MAX_NODES && (node = nodes.nextNode())) {
      if (node.nodeType === Node.TEXT_NODE && length <= textBudget) {
        // Join first so a protected value split between DOM nodes cannot leak.
        const value = brief(node.nodeValue, textBudget + 1);
        if (value) {
          text.push(value);
          length += value.length;
        }
      } else if (node instanceof HTMLElement && candidates.size < MAX_ELEMENTS && actionable(node)) {
        const canClick = node.matches(clickable);
        const canFill = field(node) && !node.readOnly;
        const canScroll = structured && scrollable(node);
        if (!canClick && !field(node) && !(structured && node instanceof HTMLSelectElement) && !canScroll) continue;
        const ref = id + ':' + candidates.size;
        const label = redact(node.getAttribute('aria-label') ?? node.labels?.[0]?.textContent ??
          (field(node) ? node.placeholder : node.textContent), secrets, 120);
        candidates.set(ref, node);
        rows.push({ ref, label, click: canClick, fill: canFill,
          ...(structured ? { ...observe.describe(node, secrets), ...(canScroll ? { scrollable: true } : {}) } : {}) });
      }
    }
    if (structured) {
      for (const el of inspection.editors) {
        if (candidates.size >= MAX_ELEMENTS) break;
        const ref = id + ':' + candidates.size;
        const label = redact(el.getAttribute('aria-label') || 'Editable text', secrets, 120);
        candidates.set(ref, el);
        rows.push({ ref, label, click: false, fill: false, role: 'textbox', enabled: true });
      }
    }
    const combined = redact(text.join(' '), secrets, MAX_TEXT);
    const result = { status: 'done', text: combined, elements: rows,
      truncated: visited > MAX_NODES || candidates.size === MAX_ELEMENTS || length >= MAX_TEXT };
    if (remember && observe.commitSnapshot(null, result).committed) {
      address = location.href;
      epoch = nextEpoch;
      refs = candidates;
    }
    return result;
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
      if (activeRefs.get(options.scopeRef)?.isContentEditable) {
        return { status: 'not_executed', reason: 'Editable text contents are not available in the tree.' };
      }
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
    if (target.status !== 'done') return target;
    if (options.operation === 'locate') {
      if (!target.ref) return { status: 'not_executed', reason: 'Take a fresh snapshot to create an element reference.' };
      return { status: 'done', ref: target.ref };
    }
    if (options.operation === 'get') return observe.get(target.node, options, inspection.values);
    if (options.operation === 'is') return observe.is(target.node, options, inspection.values);
    return { status: 'not_executed', reason: 'The inspection is unsupported.' };
  }

  globalThis.threadbearDirect = (request) => {
    if (request.action === 'inspect_elements') return inspectElements(request);
    if (request.action === 'native_pointer_target') return nativePointerTarget(request);
    if (request.action === 'native_keyboard_start') return startKeyboardReceipt(request);
    if (request.action === 'native_keyboard_finish') return finishKeyboardReceipt(request.id);
    if (request.action === 'snapshot' || request.action === 'observe') {
      return snapshot(request.id, request.epoch, request.action === 'observe');
    }
    if (request.action === 'probe_wait') {
      const source = request.condition === 'ready' || request.condition === 'url'
        ? { url: request.url }
        : snapshot(request.id, request.epoch, true, false);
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
    return input(request, el) ?? { status: 'not_executed', reason: 'Unsupported element action.' };
  };
})();
